import { traceFunction, traceMethods } from '../shared/dev.js';
import {
  DurableAttemptsExhaustedError,
  isErrorInstance,
  NonRetryableError,
  reportFailure,
} from '../shared/errors.js';
import {
  DurableAttemptTimeoutError,
  DurableResultSerializationError,
} from './errors.js';
import {
  createLifecycleHooks,
  type LifecycleHook,
  type LifecycleHooks,
  type OperationLifecycleEntity,
} from '../shared/lifecycle.js';
import { durabilityOperationMigrations } from './migrations.js';
import { durabilityMemoMigrations } from '../memoize/migrations.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.js';
import {
  createPolicyResolver,
  methodOptionsSchema,
  type MethodPolicy,
  type PolicyResolver,
} from '../shared/policy.js';
import {
  assertChannel,
  defaultChannel,
  engineFor,
  type ActiveExecution,
  type Engine,
} from '../scheduler/index.js';
import { deserialize, serialize } from '../shared/serialization.js';
import { createMemoize, deleteMemosOfDroppedTable } from '../memoize/index.js';
import type { DurableTable } from '../shared/storage.js';
import { registerTrackedSource } from '../tracker/source.js';
import type {
  DurableCall,
  HandlerMap,
  DurableOperationResult,
  DurabilityOperationEvent,
  DurableOperation,
  DurabilityConfig,
} from './types.js';
import {
  type CallRow,
  callsTable,
  readCall,
  assertOperation,
  registerCall,
  dueCalls,
  completeCall,
} from './store.js';
import { callState, trackedCalls } from './tracking.js';

const operationEntity = (call: CallRow): OperationLifecycleEntity => ({
  entityKind: 'operation',
  operation: call.operation,
  id: call.id,
  generation: call.generation_id,
});

class DurabilityCore<Handlers extends HandlerMap> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #table: DurableTable & { channel: string };
  readonly #handlers: Handlers;
  readonly #policy: PolicyResolver<MethodPolicy>;
  readonly #lifecycle: LifecycleHooks;
  readonly #emit: LifecycleHooks['emit'];
  readonly #includeResults: boolean;
  readonly #active = new Map<string, ActiveExecution>();
  readonly #executionStarts = new Map<string, Promise<void>>();

  constructor(config: DurabilityConfig<Handlers>) {
    const { handlers } = config;
    this.#channel = assertChannel(
      'Durability',
      config.channel ?? defaultChannel
    );
    this.#table = { ...callsTable, channel: this.#channel };
    this.#engine = engineFor(config);
    this.#handlers = handlers;
    this.#policy = createPolicyResolver(
      config,
      config.methods ?? {},
      methodOptionsSchema
    );
    this.#lifecycle = createLifecycleHooks(
      (hook) => this.#engine.emitter(hook),
      config.onLifecycleEvent ?? null
    );
    this.#emit = this.#lifecycle.emit;
    this.#includeResults = config.includeResults ?? false;

    const reserved = new Set(
      Object.getOwnPropertyNames(DurabilityCore.prototype)
    );

    for (const operation of Object.keys(handlers)) {
      if (reserved.has(operation)) {
        throw new Error(`"${operation}" is reserved by Durability`);
      }

      const method = Object.assign(
        traceFunction(
          `Durability.${operation}`,
          (input: { id: string; payload: unknown }) =>
            this.#run({ ...input, operation })
        ),
        {
          getResult: traceFunction(
            `Durability.${operation}.getResult`,
            (idempotencyKey: string) =>
              this.#getResult(operation, idempotencyKey)
          ),
        }
      );

      Object.defineProperty(this, operation, {
        value: method,
        enumerable: true,
      });
    }

    this.#engine.migrateSchema('operations', durabilityOperationMigrations);
    this.#engine.migrateSchema('memos', durabilityMemoMigrations);
    this.#engine.registerChannel({
      table: this.#table,
      channel: this.#channel,
      helper: 'Durability',
      runDue: (now) => this.#runDue(now),
    });
    registerTrackedSource(this, trackedCalls(this.#engine, this.#table));
  }

  /** Applies or reverts the `durability_calls` schema; see {@link migrateCapability}. */
  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    const result = migrateCapability(
      context.storage,
      'operations',
      durabilityOperationMigrations,
      target
    );

    deleteMemosOfDroppedTable(context.storage.sql, callsTable);

    return result;
  }

  /** Processes due operations and re-arms the physical alarm. */
  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Attaches a best-effort lifecycle hook alongside `onLifecycleEvent` and
   * returns a function that detaches it.
   */
  lifecycle(
    hook: (event: DurabilityOperationEvent<Handlers>) => void | Promise<void>
  ): () => void {
    // SAFETY: this instance emits only its purge event and events for its own
    // calls, whose `operation` is a key of Handlers and whose result is that
    // handler's return value.
    return this.#lifecycle.add(hook as LifecycleHook);
  }

  /**
   * Destructively removes operation records created strictly before the
   * timestamp, regardless of status, and returns how many were removed.
   */
  async purgeBefore(before: number): Promise<number> {
    const count = await this.#engine.purge(
      this.#table,
      before,
      this.#active,
      'Durable operation was purged'
    );

    this.#emit({
      type: 'purged',
      entityKind: 'operation',
      timestamp: Date.now(),
      before,
      count,
    });

    return count;
  }

  async #runDue(now: number): Promise<void> {
    const due = dueCalls(this.#engine.sql, this.#channel, now);

    // With liveTimers an active operation reschedules itself when it settles, so
    // skipping it keeps a long handler from blocking a concurrent alarm pass.
    const pending = this.#engine.liveTimers
      ? due.filter(({ id: key }) => !this.#active.has(key))
      : due;

    await this.#engine.runConcurrent(pending, async ({ id: key }) => {
      try {
        await this.#execute(key);
      } catch {
        return;
      }
    });
  }

  async #getResult(
    operation: string,
    idempotencyKey: string
  ): Promise<DurableOperationResult<unknown>> {
    const call = readCall(this.#engine.sql, this.#channel, idempotencyKey);

    if (!call) {
      return { status: 'not_found' };
    }

    assertOperation(idempotencyKey, call.operation, operation);

    return callState(call);
  }

  async #run(input: {
    id: string;
    operation: string;
    payload: unknown;
  }): Promise<void> {
    const key = input.id;
    const payload = serialize(input.payload);
    const now = Date.now();
    const generation = crypto.randomUUID();

    const { inserted, winner } = await this.#engine.transaction((sql) =>
      registerCall(sql, this.#channel, input, payload, now, generation)
    );

    if (!inserted) {
      return;
    }

    this.#emit({
      ...operationEntity(winner),
      type: 'registered',
      timestamp: now,
      attempt: 0,
    });
    // Start eagerly only when a permit is free; otherwise the reconciled alarm picks the row up.
    const eagerPermit = this.#engine.tryAcquirePermit();

    if (!eagerPermit) {
      return;
    }

    const onError = (cause: unknown) =>
      reportFailure(
        'durability.background_execution.failed',
        { operation: input.operation, id: input.id },
        cause
      );

    const background = this.#execute(key, eagerPermit)
      .then(() => this.#engine.scheduleNextAlarm())
      .catch(onError);

    this.#engine.waitUntil(background, onError);
  }

  /**
   * Looks up a call by row key and starts it unless the same generation is
   * already running. Lookups for one key are serialized so two concurrent
   * callers cannot both miss the active map while awaiting storage.
   */
  async #execute(key: string, eagerPermit?: () => void): Promise<void> {
    const previousStart = this.#executionStarts.get(key) ?? Promise.resolve();
    let releaseStart!: () => void;

    const currentStart = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });

    this.#executionStarts.set(key, currentStart);
    let permitTransferred = false;

    try {
      await previousStart;
      const call = readCall(this.#engine.sql, this.#channel, key);

      if (!call || call.status !== 'pending') {
        return;
      }

      const running = this.#active.get(key);

      if (running?.generation === call.generation_id) {
        releaseStart();
        await running.settled;

        return;
      }

      const execution = this.#start(call, eagerPermit);
      permitTransferred = true;
      releaseStart();

      return execution;
    } finally {
      releaseStart();

      if (this.#executionStarts.get(key) === currentStart) {
        this.#executionStarts.delete(key);
      }

      if (!permitTransferred) {
        eagerPermit?.();
      }
    }
  }

  #start(call: CallRow, eagerPermit: (() => void) | undefined): Promise<void> {
    const policy = this.#policy(call.operation);

    // SAFETY: the row was stored by the method for `call.operation`, which
    // takes that handler's payload; rows of removed handlers find undefined.
    const handler = this.#handlers[call.operation] as
      | ((durableCall: DurableCall<unknown>) => unknown)
      | undefined;

    return this.#engine.startExecution(
      {
        table: this.#table,
        key: call.id,
        row: call,
        label: `operation "${call.operation}"`,
        entity: operationEntity(call),
        active: this.#active,
        policy,
        emit: this.#emit,
        includeResult: this.#includeResults,
        exhaustedError: () =>
          new DurableAttemptsExhaustedError(
            'operation',
            call.operation,
            policy.maxAttempts
          ),
        timeoutError: () =>
          new DurableAttemptTimeoutError(
            call.operation,
            policy.attemptTimeoutMs
          ),
        invoke: (attempt, signal) => {
          if (!handler) {
            throw new NonRetryableError(
              `No handler registered for operation "${call.operation}"`
            );
          }

          return handler({
            id: call.id,
            operation: call.operation,
            payload: deserialize(call.payload),
            attempt,
            signal,
            memoize: createMemoize(this.#engine.sql, this.#table, {
              key: call.id,
              generation: call.generation_id,
              attempt,
            }),
          });
        },
        complete: (result, attempt) => {
          let serialized: string;

          try {
            serialized = serialize(result);
          } catch (error) {
            throw new DurableResultSerializationError(call.operation, error);
          }

          return completeCall(
            this.#engine.sql,
            this.#table,
            call,
            attempt,
            serialized
          );
        },
        isTerminal: (error) =>
          isErrorInstance(error, DurableResultSerializationError),
      },
      eagerPermit
    );
  }
}

type OperationMethods<Handlers extends HandlerMap> = {
  [Operation in keyof Handlers]: DurableOperation<Handlers[Operation]>;
};

/**
 * Alarm-backed, at-least-once durable operations for one Durable Object.
 *
 * Every handler becomes a typed method on the instance. Methods resolve once
 * the call is durably registered; read outcomes through `getResult`.
 *
 * Delivery is at least once: a handler may run again after a crash, timeout, or
 * eviction. The call `id` is a stable idempotency key; pass it to external
 * systems and make effects idempotent or reconcilable to reach an effectively
 * once outcome. See the README "Delivery and safety contract".
 *
 * @example
 * ```ts
 * class ImageJobs extends DurableObject<Env> {
 *   private readonly durability = new Durability({
 *     context: this.ctx,
 *     handlers: {
 *       resizeImage: async ({ id, payload }: DurableCall<{ imageId: string }>) =>
 *         this.env.IMAGES.resize(payload.imageId, { idempotencyKey: id }),
 *     },
 *   });
 *
 *   resize(imageId: string) {
 *     return this.durability.resizeImage({ id: `resize:${imageId}`, payload: { imageId } });
 *   }
 *
 *   alarm(info?: AlarmInvocationInfo) {
 *     return this.durability.alarm(info);
 *   }
 * }
 * ```
 */
export type Durability<Handlers extends HandlerMap> = DurabilityCore<Handlers> &
  OperationMethods<Handlers>;

/** Any `Durability` instance, without the index signature of `Durability<HandlerMap>`. */
export type AnyDurability = DurabilityCore<HandlerMap>;

export interface DurabilityConstructor {
  new <Handlers extends HandlerMap>(
    config: DurabilityConfig<Handlers>
  ): Durability<Handlers>;
  migrate: typeof DurabilityCore.migrate;
}

traceMethods(DurabilityCore.prototype, 'Durability');

// SAFETY: the constructor defines a method for every handler name on the
// instance, members TypeScript cannot declare from a generic handler map.
export const Durability = DurabilityCore as DurabilityConstructor;

export type {
  DurableCall,
  DurableHandler,
  HandlerMap,
  OperationResults,
  DurableOperationResult,
  DurabilityOperationEvent,
  DurableOperation,
  DurabilityOptions,
  DurabilityConfig,
} from './types.js';
