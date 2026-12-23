import { FanoutEnqueueError } from './errors.js';
import * as v from 'valibot';
import { traceMethods } from '../shared/dev.js';
import { reportFailure, serializeError } from '../shared/errors.js';
import {
  createLifecycleHooks,
  type LifecycleHook,
  type LifecycleHooks,
} from '../shared/lifecycle.js';
import {
  RoutingLoad,
  type EnqueueResult,
  type LoadSnapshot,
} from '../routing/load.js';
import { deleteMemosOfDroppedTable } from '../memoize/index.js';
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
import {
  claimAttempt,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.js';
import type {
  FanoutInput,
  FanoutTarget,
  FanoutEnqueueOptions,
  DurabilityFanoutConfig,
  DurabilityFanoutEvent,
} from './types.js';
import { prepareRegistration, type Registration } from './registration.js';
import {
  deliveriesTable,
  type DeliveryRow,
  readManifest,
  attemptOf,
  type Claim,
  FanoutStore,
} from './store.js';
import {
  infrastructureRetryMs,
  entity,
  DeliverySettlement,
} from './settlement.js';
import { BatchDelivery } from './batch.js';

const defaultMaxBatchSize = 10;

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
  readonly #settlement: DeliverySettlement<Body>;
  readonly #batches: BatchDelivery<Body>;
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
    const maxBatchSize = config.maxBatchSize ?? defaultMaxBatchSize;
    assertPositiveInteger('maxBatchSize', maxBatchSize);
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
    this.#store = new FanoutStore(this.#engine, this.#table, maxBatchSize);
    this.#routing = config.routing ?? new RoutingLoad();
    const dlq = config.dlq;
    this.#lifecycle = createLifecycleHooks(
      (hook) => this.#engine.emitter(hook),
      config.onLifecycleEvent ?? null
    );
    this.#emit = this.#lifecycle.emit;
    this.#settlement = new DeliverySettlement(
      this.#engine,
      this.#table,
      this.#store,
      this.#emit,
      dlq === undefined ? null : (message) => dlq.call(this, message)
    );
    this.#batches = new BatchDelivery(
      this.#engine,
      this.#table,
      this.#store,
      this.#emit,
      this.#settlement,
      this.#routing
    );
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
             WHERE channel = ? AND next_attempt_at <= ?
             ORDER BY target_id`,
            this.#channel,
            Date.now()
          )
          .toArray()
      )
      .map((row) => row.target_id);

    // Each target advances independently; a missing or slow target cannot hide
    // another target behind a global LIMIT. Each pass processes one bounded batch.
    for (const id of targets) {
      if (this.#running.has(id)) {
        continue;
      }

      const work = this.#runTarget(id).finally(() => this.#running.delete(id));
      this.#running.set(id, work);
    }

    // In-flight claims have future deadlines, but this pass must still await their settlements.
    await Promise.all(this.#running.values());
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
        await this.#settlement.deadLetter(
          claim,
          claim.row.dead_letter_reason ?? 'exhausted'
        );
      }

      if (claims.length > 0) {
        await this.#batches.deliver(target, claims, policy);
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
