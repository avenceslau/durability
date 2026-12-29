import {
  DurableRetryPolicyError,
  isErrorInstance,
  isNonRetryable,
  retryAfterMsOf,
  serializeError,
} from '../shared/errors.ts';
import type {
  DurabilityLifecycleEvent,
  Emit,
  LifecycleEntity,
} from '../shared/lifecycle.ts';
import type { AttemptPolicy } from '../shared/policy.ts';
import { deleteMemos } from '../memoize/index.ts';
import {
  claimAttempt,
  exhaustAttempts,
  isAttemptDue,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.ts';

import type { Engine } from './engine.ts';

export type ActiveExecution = {
  generation: string;
  createdAt: number;
  settled: Promise<void>;
  controller?: AbortController;
  /** True while an attempt is handling work, excluding permit waits and retry settlement. */
  invoking?: boolean;
};

export type ExecutionRow = { generation_id: string; created_at: number };

/** Everything that differs between running a durable operation and a named alarm attempt. */
export type ExecutionSpec<Result> = {
  table: DurableTable;
  key: string;
  row: ExecutionRow;
  label: string;
  entity: LifecycleEntity;
  active: Map<string, ActiveExecution>;
  policy: AttemptPolicy;
  emit: Emit;
  /** When true, the completed event carries the handler result; omitted by default to keep results out of telemetry. */
  includeResult?: boolean;
  exhaustedError: () => Error;
  timeoutError: () => Error;
  invoke: (attempt: number, signal: AbortSignal) => Result | Promise<Result>;
  /**
   * Persists a successful attempt and returns its settlement timestamp, or
   * undefined when a newer generation won. May throw to turn the success into
   * a failure.
   */
  complete: (result: Result, attempt: number) => number | undefined;
  /**
   * Runs in the transaction that fails the record for good, after the failure
   * is written, so a kind can replace the failed record atomically.
   */
  failed?: (sql: SqlStorage) => void;
  /** Kind-specific terminal rule beyond non-retryable errors and exhausted attempts. */
  isTerminal: (cause: unknown) => boolean;
};

type RetryDecision = {
  error: unknown;
  terminal: boolean;
  timestamp: number;
  nextAttemptAt: number;
};

const decideRetry = <Result>(
  spec: ExecutionSpec<Result>,
  attempt: number,
  cause: unknown
): RetryDecision => {
  const terminal =
    isNonRetryable(cause) ||
    attempt >= spec.policy.maxAttempts ||
    spec.isTerminal(cause);

  if (terminal) {
    const timestamp = Date.now();

    return { error: cause, terminal, timestamp, nextAttemptAt: timestamp };
  }

  try {
    const rawDelay = spec.policy.delay(attempt);

    if (!Number.isFinite(rawDelay) || rawDelay < 0) {
      throw new DurableRetryPolicyError(spec.label);
    }

    const delay = Math.round(Math.max(rawDelay, retryAfterMsOf(cause)));
    const timestamp = Date.now();

    if (
      !Number.isSafeInteger(delay) ||
      !Number.isSafeInteger(timestamp + delay)
    ) {
      throw new DurableRetryPolicyError(spec.label);
    }

    return {
      error: cause,
      terminal: false,
      timestamp,
      nextAttemptAt: timestamp + delay,
    };
  } catch (policyError) {
    const timestamp = Date.now();

    return {
      error: isErrorInstance(policyError, DurableRetryPolicyError)
        ? policyError
        : new DurableRetryPolicyError(spec.label, policyError),
      terminal: true,
      timestamp,
      nextAttemptAt: timestamp,
    };
  }
};

export class Attempts {
  constructor(
    private readonly engine: Pick<
      Engine,
      | 'sql'
      | 'acquirePermit'
      | 'transactionSync'
      | 'transaction'
      | 'notify'
      | 'timer'
    >,
    private readonly stopping: () => boolean
  ) {}

  run<Result>(
    spec: ExecutionSpec<Result>,
    activeExecution: ActiveExecution,
    settleActive: () => void,
    eagerPermit?: () => void
  ): Promise<void> {
    const { key, row, policy } = spec;
    let releasePermit = eagerPermit;

    return (async (): Promise<void> => {
      releasePermit ??= await this.engine.acquirePermit();

      if (this.stopping()) {
        return;
      }

      // An alarm pass lists due rows before it has permits for them, so by now
      // this row may have failed and been rescheduled by another execution.
      if (
        !isAttemptDue(
          this.engine.sql,
          spec.table,
          key,
          row.generation_id,
          Date.now()
        )
      ) {
        return;
      }

      const attempt = claimAttempt(
        this.engine.sql,
        spec.table,
        key,
        row.generation_id,
        policy.maxAttempts
      );

      if (attempt === undefined) {
        await this.failExhausted(spec);

        return;
      }

      const startedAt = Date.now();
      spec.emit({
        ...spec.entity,
        type: 'attempt_started',
        timestamp: startedAt,
        attempt,
      });
      const controller = new AbortController();
      activeExecution.controller = controller;
      let cancelTimeout: (() => void) | undefined;

      try {
        await Promise.resolve();

        if (this.stopping()) {
          return;
        }

        const timeoutResult = new Promise<never>((_resolve, reject) => {
          cancelTimeout = this.engine.timer.schedule(() => {
            const error = spec.timeoutError();
            // An abort listener can synchronously resolve the handler promise.
            reject(error);
            controller.abort(error);
          }, policy.attemptTimeoutMs);
        });

        activeExecution.invoking = true;

        const handlerResult = Promise.resolve(
          spec.invoke(attempt, controller.signal)
        );

        // The race handles failure; observe the handler even if the timeout wins.
        void handlerResult.catch(() => undefined);

        const handlerValue = await Promise.race([handlerResult, timeoutResult]);

        activeExecution.invoking = false;
        // One transaction: a failed memo cleanup must undo the completion, not orphan the memos.

        const timestamp = this.engine.transactionSync((sql) => {
          const completedAt = spec.complete(handlerValue, attempt);

          if (completedAt !== undefined) {
            deleteMemos(sql, spec.table, key);
          }

          return completedAt;
        });

        if (timestamp !== undefined) {
          this.engine.notify(spec.table, key, row);

          const completed: Extract<
            DurabilityLifecycleEvent,
            { outcome: 'completed' }
          > = {
            ...spec.entity,
            type: 'attempt_settled',
            timestamp,
            attempt,
            durationMs: Math.max(0, timestamp - startedAt),
            outcome: 'completed',
          };

          if (spec.includeResult) {
            completed.result = handlerValue;
          }

          spec.emit(completed);
        }
      } catch (caught) {
        activeExecution.invoking = false;
        await this.settleFailure(spec, attempt, startedAt, caught);
      } finally {
        cancelTimeout?.();
      }
    })().finally(() => {
      // Waiting for a timed-out handler that never settles would block its retry.
      releasePermit?.();
      settleActive();
    });
  }

  private async failExhausted<Result>(
    spec: ExecutionSpec<Result>
  ): Promise<void> {
    const { key, row, policy } = spec;
    const exhausted = serializeError(spec.exhaustedError());

    const attempt = await this.engine.transaction((sql) => {
      const exhaustedAttempt = exhaustAttempts(
        sql,
        spec.table,
        key,
        row.generation_id,
        policy.maxAttempts,
        exhausted
      );

      if (exhaustedAttempt !== undefined) {
        deleteMemos(sql, spec.table, key);
        spec.failed?.(sql);
      }

      return exhaustedAttempt;
    });

    if (attempt === undefined) {
      return;
    }

    this.engine.notify(spec.table, key);
    spec.emit({
      ...spec.entity,
      type: 'terminal',
      timestamp: Date.now(),
      attempt,
      reason: 'attempts_exhausted',
      error: exhausted,
    });
  }

  private async settleFailure<Result>(
    spec: ExecutionSpec<Result>,
    attempt: number,
    startedAt: number,
    cause: unknown
  ): Promise<void> {
    const { key, row } = spec;
    const decision = decideRetry(spec, attempt, cause);
    const serializedError = serializeError(decision.error);

    const updated = await this.engine.transaction((sql) => {
      const owned = updateAttempt(
        sql,
        spec.table,
        { key, generation: row.generation_id, attempt },
        'status = ?, next_attempt_at = ?, last_error = ?, last_error_name = ?',
        decision.terminal ? 'failed' : 'pending',
        decision.nextAttemptAt,
        serializedError.message,
        serializedError.name
      );

      if (owned && decision.terminal) {
        deleteMemos(sql, spec.table, key);
        spec.failed?.(sql);
      }

      return owned;
    });

    if (!updated) {
      return;
    }

    if (decision.terminal) {
      this.engine.notify(spec.table, key);
    }

    const settled = {
      ...spec.entity,
      type: 'attempt_settled' as const,
      timestamp: decision.timestamp,
      attempt,
      durationMs: Math.max(0, decision.timestamp - startedAt),
      error: serializedError,
    };

    spec.emit(
      decision.terminal
        ? { ...settled, outcome: 'failed' }
        : {
            ...settled,
            outcome: 'retry_scheduled',
            nextAttemptAt: decision.nextAttemptAt,
          }
    );
  }
}
