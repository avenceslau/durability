import { FanoutSettlementError, FanoutTimeoutError } from './errors.ts';
import {
  DurableRetryPolicyError,
  reportFailure,
  serializeError,
  type SerializedError,
} from '../shared/errors.ts';
import type {
  FanoutLifecycleEntity,
  LifecycleHooks,
} from '../shared/lifecycle.ts';
import type { MessageWrite, StoredMessage } from './stored-message.ts';
import type { AttemptPolicy } from '../shared/policy.ts';
import type { Engine } from '../scheduler/index.ts';
import { deserialize } from '../shared/serialization.ts';
import { updateAttempt, type DurableTable } from '../shared/storage.ts';
import {
  type DeliveryRow,
  attemptOf,
  type Claim,
  type FanoutStore,
} from './store.ts';

type DeadLetterReason = NonNullable<StoredMessage['failure']>['reason'];

export const infrastructureRetryMs = 60_000;

export const entity = (claim: Claim): FanoutLifecycleEntity => ({
  entityKind: 'fanout_delivery',
  id: claim.message.id,
  target: claim.row.target_id,
  generation: claim.row.generation_id,
});

export const deliveryIdentity = (row: DeliveryRow): string =>
  JSON.stringify([row.generation_id, row.target_id]);

export class DeliverySettlement<Body> {
  readonly #engine: Engine;
  readonly #table: DurableTable & { channel: string };
  readonly #store: FanoutStore;
  readonly #emit: LifecycleHooks['emit'];
  readonly #dlq: MessageWrite<Body> | null;

  constructor(
    engine: Engine,
    table: DurableTable & { channel: string },
    store: FanoutStore,
    emit: LifecycleHooks['emit'],
    dlq: MessageWrite<Body> | null
  ) {
    this.#engine = engine;
    this.#table = table;
    this.#store = store;
    this.#emit = emit;
    this.#dlq = dlq;
  }

  async remove(row: DeliveryRow): Promise<void> {
    await this.#store.transaction((sql) => {
      if (!this.#store.removeDelivery(sql, row)) {
        throw new FanoutSettlementError(row.id);
      }
    });
  }

  async retry(
    claim: Claim,
    policy: AttemptPolicy,
    override: number | null,
    error: SerializedError,
    startedAt: number
  ): Promise<void> {
    const { row } = claim;

    if (row.attempt >= policy.maxAttempts) {
      await this.deadLetter(claim, 'exhausted', error);

      return;
    }

    let nextAttemptAt: number;

    try {
      nextAttemptAt = this.#nextAttemptAt(row, policy, override);
    } catch (caught) {
      await this.deadLetter(claim, 'exhausted', serializeError(caught));

      return;
    }

    await this.#store.transaction((sql) => {
      const updated = updateAttempt(
        sql,
        this.#table,
        attemptOf(row),
        'next_attempt_at = ?, last_error = ?, last_error_name = ?',
        nextAttemptAt,
        error.message,
        error.name
      );

      if (!updated) {
        throw new FanoutSettlementError(row.id);
      }
    });

    const timestamp = Date.now();
    this.#emitRetryScheduled(
      claim,
      nextAttemptAt,
      error,
      timestamp,
      Math.max(0, timestamp - startedAt)
    );
  }

  async retryBatch(
    failures: Array<{ claim: Claim; error: SerializedError }>,
    policy: AttemptPolicy,
    startedAt: number
  ): Promise<void> {
    const scheduled: Array<{
      claim: Claim;
      nextAttemptAt: number;
      error: SerializedError;
    }> = [];

    const exhausted: Array<{ claim: Claim; failure: SerializedError }> = [];

    for (const { claim, error } of failures) {
      const { row } = claim;

      if (row.attempt >= policy.maxAttempts) {
        exhausted.push({ claim, failure: error });
        continue;
      }

      try {
        scheduled.push({
          claim,
          nextAttemptAt: this.#nextAttemptAt(row, policy, null),
          error,
        });
      } catch (caught) {
        exhausted.push({ claim, failure: serializeError(caught) });
      }
    }

    if (scheduled.length > 0) {
      const updated = await this.#store.transaction((sql) => {
        const settled: typeof scheduled = [];

        for (const item of scheduled) {
          const stillOwnsAttempt = updateAttempt(
            sql,
            this.#table,
            attemptOf(item.claim.row),
            'next_attempt_at = ?, last_error = ?, last_error_name = ?',
            item.nextAttemptAt,
            item.error.message,
            item.error.name
          );

          if (stillOwnsAttempt) {
            settled.push(item);
          }
        }

        return settled;
      });

      const timestamp = Date.now();
      const durationMs = Math.max(0, timestamp - startedAt);

      for (const { claim, nextAttemptAt, error } of updated) {
        this.#emitRetryScheduled(
          claim,
          nextAttemptAt,
          error,
          timestamp,
          durationMs
        );
      }
    }

    for (const { claim, failure: deadLetterError } of exhausted) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.deadLetter(claim, 'exhausted', deadLetterError);
      } catch (error) {
        if (error instanceof FanoutSettlementError) {
          continue;
        }

        throw error;
      }
    }
  }

  #nextAttemptAt(
    row: DeliveryRow,
    policy: AttemptPolicy,
    override: number | null
  ): number {
    const rawDelay = override === null ? policy.delay(row.attempt) : override;
    const delay = Math.round(rawDelay);
    const nextAttemptAt = Date.now() + delay;

    if (
      !Number.isFinite(rawDelay) ||
      rawDelay < 0 ||
      !Number.isSafeInteger(nextAttemptAt)
    ) {
      throw new DurableRetryPolicyError('fanout');
    }

    return nextAttemptAt;
  }

  #emitRetryScheduled(
    claim: Claim,
    nextAttemptAt: number,
    error: SerializedError,
    timestamp: number,
    durationMs: number
  ): void {
    this.#emit({
      ...entity(claim),
      type: 'attempt_settled',
      timestamp,
      attempt: claim.row.attempt,
      durationMs,
      outcome: 'retry_scheduled',
      nextAttemptAt,
      error,
    });
  }

  async deadLetter(
    claim: Claim,
    reason: DeadLetterReason,
    failure?: SerializedError
  ): Promise<void> {
    const { row, message } = claim;
    const timestamp = row.dead_lettered_at ?? Date.now();

    const error =
      failure ??
      (row.last_error === null
        ? null
        : { name: row.last_error_name ?? 'Error', message: row.last_error });

    // Without a DLQ nothing could ever accept this delivery, and retrying the
    // dead-letter step would keep the object awake forever, so it is dropped.
    const dlq = this.#dlq;

    if (dlq === null) {
      await this.remove(row);
      this.#emitTerminal(claim, reason, error);

      return;
    }

    // Persist intent BEFORE external I/O: eviction or timeout must never turn
    // a terminal decision into another consumer delivery.
    await this.#store.transaction((sql) => {
      const updated = updateAttempt(
        sql,
        this.#table,
        attemptOf(row),
        `phase = 'dead_letter', dead_lettered_at = ?, dead_letter_reason = ?,
         next_attempt_at = ?, last_error = ?, last_error_name = ?`,
        timestamp,
        reason,
        Date.now() + infrastructureRetryMs,
        error?.message ?? null,
        error?.name ?? null
      );

      if (!updated) {
        throw new FanoutSettlementError(row.id);
      }
    });

    try {
      const stored: StoredMessage<Body> = {
        id: deliveryIdentity(row),
        messageId: message.id,
        target: row.target_id,
        // SAFETY: enqueue is the only writer of message payloads, each
        // serialized from a Body.
        body: deserialize(message.payload) as Body,
        enqueuedAt: message.created_at,
        storedAt: timestamp,
        attempts: row.attempt,
        failure: { reason, error },
      };

      await this.deadline(() => dlq(stored), infrastructureRetryMs);
      await this.remove(row);
      this.#emitTerminal(claim, reason, error);
    } catch (caught) {
      reportFailure(
        'durability.fanout.dead_letter_failed',
        { id: message.id, target: row.target_id },
        caught
      );
    }
  }

  #emitTerminal(
    claim: Claim,
    reason: DeadLetterReason,
    error: SerializedError | null
  ): void {
    this.#emit({
      ...entity(claim),
      type: 'terminal',
      timestamp: Date.now(),
      attempt: claim.row.attempt,
      reason: reason === 'explicit' ? 'dead_lettered' : 'attempts_exhausted',
      error: error ?? {
        name: 'DeadLetter',
        message: 'Dead-lettered by consumer',
      },
    });
  }

  deadline<Result>(
    run: () => Promise<Result>,
    timeoutMs: number,
    onTimeout: (() => void) | null = null
  ): Promise<Result> {
    return this.#engine.timer.withTimeout(
      Promise.resolve().then(run),
      timeoutMs,
      () => {
        if (onTimeout !== null) {
          onTimeout();
        }

        return new FanoutTimeoutError(timeoutMs);
      }
    );
  }
}
