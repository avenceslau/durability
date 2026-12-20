import {
  FanoutEnqueueError,
  FanoutSettlementError,
  FanoutTimeoutError,
} from './errors.js';
import * as v from 'valibot';
import { traceFunction, traceMethods } from '../shared/dev.js';
import {
  DurableRetryPolicyError,
  reportFailure,
  serializeError,
  type SerializedError,
} from '../shared/errors.js';
import {
  createLifecycleHooks,
  type FanoutLifecycleEntity,
  type LifecycleHook,
  type LifecycleHooks,
} from '../shared/lifecycle.js';
import {
  RoutingLoad,
  type EnqueueResult,
  type LoadSnapshot,
} from '../routing/load.js';
import type { MessageWrite, StoredMessage } from './stored-message.js';
import { createMemoize, deleteMemosOfDroppedTable } from '../memoize/index.js';
import { durabilityFanoutMigrations } from './migrations.js';
import { durabilityMemoMigrations } from '../memoize/migrations.js';
import { migrateCapability } from '../shared/migrations.js';
import {
  assertPositiveInteger,
  createPolicyResolver,
  methodOptionsSchema,
  type AttemptPolicy,
} from '../shared/policy.js';
import { isFunction } from '../shared/predicates.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type Engine,
} from '../scheduler/index.js';
import { deserialize } from '../shared/serialization.js';
import {
  claimAttempt,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.js';
import type {
  FanoutInput,
  DurabilityFanoutMessage,
  FanoutTarget,
  FanoutEnqueueOptions,
  DurabilityFanoutConfig,
  DurabilityFanoutEvent,
} from './types.js';
import { prepareRegistration, type Registration } from './registration.js';
import {
  deliveriesTable,
  deliveryRowSchema,
  type DeliveryRow,
  readManifest,
  attemptOf,
  type Claim,
  FanoutStore,
} from './store.js';

type DeadLetterReason = NonNullable<StoredMessage['failure']>['reason'];

type Settlement = {
  claim: Claim;
  finished?: boolean;
  completed?: boolean;
  outcome?: 'ack' | 'retry' | 'deadLetter';
  pending?: Promise<void>;
  storageError?: SerializedError;
};

const infrastructureRetryMs = 60_000;

const entity = (claim: Claim): FanoutLifecycleEntity => ({
  entityKind: 'fanout_delivery',
  id: claim.message.id,
  target: claim.row.target_id,
  generation: claim.row.generation_id,
});

const deliveryIdentity = (row: DeliveryRow): string =>
  JSON.stringify([row.generation_id, row.target_id]);

/**
 * A composable DO capability: durable, independent delivery to static named
 * targets. Share a scheduler with operations/alarms on the same object.
 * Register targets under stable IDs; removing a target pauses its pending work.
 */
export class DurabilityFanout<Body = unknown> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #table: DurableTable & { channel: string };
  readonly #routing: RoutingLoad;
  readonly #targets: Map<string, FanoutTarget<Body>>;
  readonly #policies: Map<string, AttemptPolicy>;
  readonly #dlq: MessageWrite<Body> | undefined;
  readonly #maxBatchSize: number;
  readonly #batchDelayMs: number;
  readonly #lifecycle: LifecycleHooks;
  readonly #emit: LifecycleHooks['emit'];
  readonly #running = new Map<string, Promise<void>>();
  readonly #store: FanoutStore;

  constructor(config: DurabilityFanoutConfig<Body>) {
    this.#channel = assertChannel(
      'DurabilityFanout',
      config.channel ?? defaultChannel
    );
    this.#table = { ...deliveriesTable, channel: this.#channel };
    this.#maxBatchSize = config.maxBatchSize ?? 10;
    assertPositiveInteger('maxBatchSize', this.#maxBatchSize);
    this.#batchDelayMs = config.batchDelayMs ?? 0;

    if (!Number.isSafeInteger(this.#batchDelayMs) || this.#batchDelayMs < 0) {
      throw new RangeError('batchDelayMs must be a non-negative integer');
    }

    this.#targets = new Map(
      Object.entries(config.targets).map(([id, target]) => [id, { ...target }])
    );

    if (this.#targets.size === 0) {
      throw new TypeError('Fanout requires at least one static target');
    }

    this.#policies = new Map();

    for (const [id, target] of this.#targets) {
      if (!id || (!isFunction(target.deliver) && !isFunction(target.storage))) {
        throw new TypeError(`Invalid fanout target "${id}"`);
      }

      this.#policies.set(
        id,
        createPolicyResolver(config, { [id]: target }, methodOptionsSchema)(id)
      );
    }

    this.#engine = engineFor(config);
    this.#store = new FanoutStore(
      this.#engine,
      this.#table,
      this.#maxBatchSize
    );
    this.#routing = config.routing ?? new RoutingLoad();
    this.#dlq = config.dlq;
    this.#lifecycle = createLifecycleHooks(
      (hook) => this.#engine.emitter(hook),
      config.onLifecycleEvent
    );
    this.#emit = this.#lifecycle.emit;
    this.#engine.migrateSchema('fanout', durabilityFanoutMigrations);
    this.#engine.migrateSchema('memos', durabilityMemoMigrations);
    this.#engine.registerChannel({
      table: this.#table,
      channel: this.#channel,
      helper: 'DurabilityFanout',
      runDue: () => this.#runDue(),
    });
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ) {
    const result = migrateCapability(
      context.storage,
      'fanout',
      durabilityFanoutMigrations,
      target
    );

    deleteMemosOfDroppedTable(context.storage.sql, deliveriesTable);

    return result;
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Attaches a best-effort lifecycle hook alongside `onLifecycleEvent` and
   * returns a function that detaches it.
   */
  lifecycle(
    hook: (event: DurabilityFanoutEvent) => void | Promise<void>
  ): () => void {
    // SAFETY: every event this instance emits spreads entity(claim), so it is
    // a fanout_delivery event.
    return this.#lifecycle.add(hook as LifecycleHook);
  }

  async load(): Promise<LoadSnapshot> {
    return this.#routing.snapshot(this.#store.pendingCount());
  }

  /**
   * Atomically accepts the whole batch, including its frozen target set.
   * Definite input conflicts return success:false. Storage/commit uncertainty
   * throws: a transport failure is never represented as definite rejection.
   * IDs deduplicate while their registration is retained, not forever.
   */
  async enqueue(
    messages: FanoutInput<Body> | FanoutInput<Body>[],
    options: FanoutEnqueueOptions = {}
  ): Promise<EnqueueResult<string[]>> {
    const finish = this.#routing.begin('inbound');
    let batch: Registration;

    try {
      batch = prepareRegistration(messages, options, this.#targets);
    } catch (error) {
      finish();

      return {
        success: false,
        error: serializeError(error),
        load: await this.load(),
      };
    }

    let registered: Claim[];

    try {
      registered = await this.#store.transaction((sql) =>
        this.#store.register(sql, batch, this.#batchDelayMs)
      );
    } catch (error) {
      if (!(error instanceof FanoutEnqueueError)) {
        throw error;
      }

      finish();

      return {
        success: false,
        error: serializeError(error),
        load: await this.load(),
      };
    } finally {
      finish();
    }

    for (const claim of registered) {
      this.#emit({
        ...entity(claim),
        type: 'registered',
        timestamp: claim.message.created_at,
        attempt: 0,
      });
    }

    const load = await this.load();

    // Delayed first attempts are not due yet; the scheduler wakes for them.
    if (registered.length > 0 && this.#batchDelayMs === 0) {
      const onError = (cause: unknown) =>
        reportFailure('durability.fanout.failed', {}, cause);

      const work = this.#runDue()
        .then(() => this.#engine.scheduleNextAlarm())
        .catch(onError);

      this.#engine.waitUntil(work, onError);
    }

    return { success: true, value: batch.entries.map(({ id }) => id), load };
  }

  async #runDue(): Promise<void> {
    const targets = v
      .parse(
        v.array(v.object({ target_id: v.string() })),
        this.#engine.sql
          .exec(
            `SELECT DISTINCT target_id FROM durability_fanout_deliveries
             WHERE channel = ?
             ORDER BY target_id`,
            this.#channel
          )
          .toArray()
      )
      .map((row) => row.target_id);

    // Each target advances independently; a missing or slow target cannot hide
    // another target behind a global LIMIT. Each pass processes one bounded batch.
    await Promise.all(
      targets.map((id) => {
        const running = this.#running.get(id);

        if (running) {
          return running;
        }

        const work = this.#runTarget(id).finally(() =>
          this.#running.delete(id)
        );

        this.#running.set(id, work);

        return work;
      })
    );
  }

  async #runTarget(id: string): Promise<void> {
    const release = await this.#engine.acquirePermit();

    try {
      const due = this.#store.listDue(id, Date.now());

      if (due.length === 0) {
        return;
      }

      const target = this.#targets.get(id);
      const policy = this.#policies.get(id);

      if (!target || !policy) {
        reportFailure(
          'durability.fanout.target_missing',
          { target: id },
          new Error(`Target "${id}" is no longer configured; retaining work`)
        );
        await this.#postpone(due);

        return;
      }

      // One transaction claims the whole batch: per-message transactions made the
      // pass cost O(batch) commits, which capped a shard's throughput.
      const { claims, terminal } = await this.#store.transaction((sql) => {
        const claimed: Claim[] = [];
        const exhausted: Claim[] = [];
        const deadline = Date.now() + policy.attemptTimeoutMs;

        for (const row of due) {
          const message = readManifest(sql, this.#channel, row.message_key);

          if (!message || message.generation_id !== row.generation_id) {
            throw new Error('Fanout delivery is missing its message manifest');
          }

          if (
            row.phase === 'dead_letter' ||
            row.attempt >= policy.maxAttempts
          ) {
            exhausted.push({ row, message });
            continue;
          }

          const attempt = claimAttempt(
            sql,
            this.#table,
            row.id,
            row.generation_id,
            policy.maxAttempts,
            deadline
          );

          if (attempt === undefined) {
            continue;
          }

          claimed.push({ row: { ...row, attempt }, message });
        }

        return { claims: claimed, terminal: exhausted };
      });

      for (const claim of terminal) {
        // eslint-disable-next-line no-await-in-loop
        await this.#deadLetter(
          claim,
          claim.row.dead_letter_reason ?? 'exhausted'
        );
      }

      if (claims.length > 0) {
        await this.#deliver(target, claims, policy);
      }
    } finally {
      release();
    }
  }

  async #postpone(rows: DeliveryRow[]): Promise<void> {
    await this.#store.transaction((sql) => {
      for (const row of rows) {
        updateAttempt(
          sql,
          this.#table,
          attemptOf(row),
          'next_attempt_at = ?',
          Date.now() + infrastructureRetryMs
        );
      }
    });
  }

  async #deliver(
    target: FanoutTarget<Body>,
    claims: Claim[],
    policy: AttemptPolicy
  ): Promise<void> {
    const startedAt = Date.now();
    const finish = this.#routing.begin('outbound');

    const batch = { closed: false };
    const states: Settlement[] = claims.map((claim) => ({ claim }));

    const deliveries = states.map((state) => ({
      state,
      message: this.#message(state, policy, startedAt, batch),
    }));

    for (const claim of claims) {
      this.#emit({
        ...entity(claim),
        type: 'attempt_started',
        timestamp: startedAt,
        attempt: claim.row.attempt,
      });
    }

    let failure = serializeError(
      new Error('Consumer returned without settling the message')
    );

    const stored: Settlement[] = [];

    const close = () => {
      batch.closed = true;
    };

    const invoke = async () => {
      let invocationFailed = false;
      let invocationError: unknown;

      if (target.deliver) {
        try {
          await target.deliver(deliveries.map(({ message }) => message));
        } catch (error) {
          invocationFailed = true;
          invocationError = error;
        }
      } else {
        await Promise.all(
          deliveries.map(async ({ state, message }) => {
            try {
              await target.storage({
                id: message.deliveryId,
                messageId: message.id,
                target: message.target,
                body: message.body,
                enqueuedAt: message.enqueuedAt,
                storedAt: Date.now(),
                attempts: message.attempt,
              });
            } catch (error) {
              if (!batch.closed) {
                state.storageError = serializeError(error);
              }

              return;
            }

            if (!batch.closed) {
              stored.push(state);
            }
          })
        );
      }

      // A timed-out callback can return while a sibling's DLQ write is pending.
      if (batch.closed) {
        return;
      }

      close();

      if (target.deliver && target.ackOnReturn && !invocationFailed) {
        this.#ackUnsettled(states, startedAt);
      }

      this.#ackUnsettled(stored, startedAt);

      const settlements = await Promise.allSettled(
        states.map((state) => state.pending)
      );

      if (invocationFailed) {
        throw invocationError;
      }

      const rejected = settlements.find(
        (settlement) => settlement.status === 'rejected'
      );

      if (rejected?.status === 'rejected') {
        throw rejected.reason;
      }
    };

    try {
      await this.#deadline(invoke, policy.attemptTimeoutMs, close);
    } catch (error) {
      failure = serializeError(error);
    } finally {
      close();
      finish();
    }

    // A timeout skips the acknowledgement above; writes that finished in time
    // are still acknowledged rather than written again. Only that late
    // acknowledgement is awaited, under a deadline of its own: one the attempt
    // deadline already gave up on keeps its persisted claim deadline.
    const late = this.#ackUnsettled(stored, startedAt);

    if (late.length > 0) {
      try {
        await this.#deadline(
          () => Promise.allSettled(late.map((state) => state.pending)),
          infrastructureRetryMs
        );
      } catch (error) {
        if (!(error instanceof FanoutTimeoutError)) {
          throw error;
        }
      }
    }

    for (const state of states) {
      if (state.completed) {
        continue;
      }

      if (state.outcome !== undefined) {
        // Pending actions retain their persisted claim deadline. Failed actions
        // may have committed despite throwing; consult state before retrying.
        if (!state.finished) {
          continue;
        }

        const current = v.parse(
          v.optional(deliveryRowSchema),
          this.#engine.sql
            .exec(
              `SELECT * FROM durability_fanout_deliveries
                 WHERE channel = ? AND id = ?`,
              this.#channel,
              state.claim.row.id
            )
            .toArray()[0]
        );

        if (
          !current ||
          current.generation_id !== state.claim.row.generation_id ||
          current.attempt !== state.claim.row.attempt ||
          current.phase === 'dead_letter'
        ) {
          continue;
        }
      }

      state.outcome = 'retry';
      // eslint-disable-next-line no-await-in-loop
      await this.#retry(
        state.claim,
        policy,
        undefined,
        state.storageError ?? failure,
        startedAt
      );
    }
  }

  /** Acks every unsettled message of a batch in one transaction. */
  #ackUnsettled(states: Settlement[], startedAt: number): Settlement[] {
    const unsettled = states.filter((state) => state.outcome === undefined);

    if (unsettled.length === 0) {
      return unsettled;
    }

    const removed = this.#store.transaction((sql) => {
      const ids = new Set<string>();

      for (const { claim } of unsettled) {
        if (this.#store.removeDelivery(sql, claim.row)) {
          ids.add(claim.row.id);
        }
      }

      return ids;
    });

    for (const state of unsettled) {
      state.outcome = 'ack';
      state.pending = removed
        .then((ids) => {
          // A row a later attempt already reclaimed stays with that attempt.
          if (!ids.has(state.claim.row.id)) {
            return undefined;
          }

          state.completed = true;
          this.#emit({
            ...entity(state.claim),
            type: 'attempt_settled',
            timestamp: Date.now(),
            attempt: state.claim.row.attempt,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: 'completed',
          });

          return undefined;
        })
        .finally(() => {
          state.finished = true;
        });
      void state.pending.catch(() => undefined);
    }

    return unsettled;
  }

  #message(
    state: Settlement,
    policy: AttemptPolicy,
    startedAt: number,
    batch: { closed: boolean }
  ): DurabilityFanoutMessage<Body> {
    const { row, message } = state.claim;

    const identity = {
      deliveryId: deliveryIdentity(row),
      target: row.target_id,
    };

    const settle = (
      outcome: NonNullable<Settlement['outcome']>,
      action: () => Promise<void>
    ): Promise<void> => {
      if (batch.closed || state.outcome !== undefined) {
        return Promise.reject(
          new FanoutSettlementError(message.id, state.outcome)
        );
      }

      state.outcome = outcome;
      state.pending = action()
        .then(() => {
          state.completed = true;

          return undefined;
        })
        .finally(() => {
          state.finished = true;
        });
      void state.pending.catch(() => undefined);

      return state.pending;
    };

    return {
      id: message.id,
      ...identity,
      // SAFETY: enqueue is the only writer of message payloads, each
      // serialized from a Body.
      body: deserialize(message.payload) as Body,
      enqueuedAt: message.created_at,
      attempt: row.attempt,
      memoize: createMemoize(this.#engine.sql, this.#table, attemptOf(row)),
      ack: traceFunction(
        'DurabilityFanoutMessage.ack',
        () =>
          settle('ack', async () => {
            await this.#remove(row);
            this.#emit({
              ...entity(state.claim),
              type: 'attempt_settled',
              timestamp: Date.now(),
              attempt: row.attempt,
              durationMs: Math.max(0, Date.now() - startedAt),
              outcome: 'completed',
            });
          }),
        identity
      ),
      retry: traceFunction(
        'DurabilityFanoutMessage.retry',
        (delayMs?: number) => {
          if (
            delayMs !== undefined &&
            (!Number.isSafeInteger(delayMs) ||
              delayMs < 0 ||
              !Number.isSafeInteger(Date.now() + delayMs))
          ) {
            return Promise.reject(
              new RangeError(
                'delayMs must produce a non-negative safe-integer timestamp'
              )
            );
          }

          return settle('retry', () =>
            this.#retry(
              state.claim,
              policy,
              delayMs,
              { name: 'Retry', message: 'Retried by consumer' },
              startedAt
            )
          );
        },
        identity
      ),
      deadLetter: traceFunction(
        'DurabilityFanoutMessage.deadLetter',
        () =>
          settle('deadLetter', () => this.#deadLetter(state.claim, 'explicit')),
        identity
      ),
    };
  }

  async #remove(row: DeliveryRow): Promise<void> {
    await this.#store.transaction((sql) => {
      if (!this.#store.removeDelivery(sql, row)) {
        throw new FanoutSettlementError(row.id);
      }
    });
  }

  async #retry(
    claim: Claim,
    policy: AttemptPolicy,
    override: number | undefined,
    error: SerializedError,
    startedAt: number
  ): Promise<void> {
    const { row } = claim;

    if (row.attempt >= policy.maxAttempts) {
      await this.#deadLetter(claim, 'exhausted', error);

      return;
    }

    let nextAttemptAt: number;

    try {
      const rawDelay = override ?? policy.delay(row.attempt);
      const delay = Math.round(rawDelay);
      nextAttemptAt = Date.now() + delay;

      if (
        !Number.isFinite(rawDelay) ||
        rawDelay < 0 ||
        !Number.isSafeInteger(nextAttemptAt)
      ) {
        throw new DurableRetryPolicyError('fanout');
      }
    } catch (caught) {
      await this.#deadLetter(claim, 'exhausted', serializeError(caught));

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
    this.#emit({
      ...entity(claim),
      type: 'attempt_settled',
      timestamp: Date.now(),
      attempt: row.attempt,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome: 'retry_scheduled',
      nextAttemptAt,
      error,
    });
  }

  async #deadLetter(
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
    if (!this.#dlq) {
      await this.#remove(row);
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

      await this.#deadline(() => this.#dlq!(stored), infrastructureRetryMs);
      await this.#remove(row);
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

  #deadline<Result>(
    run: () => Promise<Result>,
    timeoutMs: number,
    onTimeout?: () => void
  ): Promise<Result> {
    return this.#engine.timer.withTimeout(
      Promise.resolve().then(run),
      timeoutMs,
      () => {
        onTimeout?.();

        return new FanoutTimeoutError(timeoutMs);
      }
    );
  }
}

traceMethods(DurabilityFanout.prototype, 'DurabilityFanout');

export type {
  FanoutInput,
  DurabilityFanoutMessage,
  FanoutTarget,
  FanoutEnqueueOptions,
  DurabilityFanoutConfig,
  DurabilityFanoutEvent,
} from './types.js';
