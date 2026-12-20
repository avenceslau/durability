import * as v from 'valibot';
import { traceFunction, traceMethods } from '../shared/dev.js';
import {
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
  DurableAttemptsExhaustedError,
  DurableAttemptTimeoutError,
  DurableResultSerializationError,
  isErrorInstance,
  NonRetryableError,
  reportFailure,
} from '../shared/errors.js';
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
import { canonical, deserialize, serialize } from '../shared/serialization.js';
import {
  createMemoize,
  deleteMemosOfDroppedTable,
  memoizedKeys,
} from '../memoize/index.js';
import {
  listCreated,
  updateAttempt,
  type DurableTable,
} from '../shared/storage.js';
import {
  registerTrackedSource,
  type UntypedRecord,
  type UntypedSource,
} from '../tracker/source.js';
import type {
  DurableCall,
  HandlerMap,
  DurableOperationResult,
  DurabilityOperationEvent,
  DurableOperation,
  DurabilityConfig,
} from './types.js';

const callRowSchema = v.object({
  id: v.string(),
  channel: v.string(),
  operation: v.string(),
  payload: v.string(),
  status: v.picklist(['pending', 'completed', 'failed']),
  result: v.nullable(v.string()),
  attempt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  last_error: v.nullable(v.string()),
  last_error_name: v.nullable(v.string()),
  completed_at: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  created_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  generation_id: v.string(),
});

type CallRow = v.InferOutput<typeof callRowSchema>;

const callsTable: DurableTable = { name: 'durability_calls', key: 'id' };

const readCall = (
  sql: SqlStorage,
  channel: string,
  id: string
): CallRow | undefined =>
  v.parse(
    v.optional(callRowSchema),
    sql
      .exec(
        'SELECT * FROM durability_calls WHERE channel = ? AND id = ?',
        channel,
        id
      )
      .toArray()[0]
  );

const assertOperation = (
  id: string,
  existingOperation: string,
  requestedOperation: string
): void => {
  if (existingOperation !== requestedOperation) {
    throw new DuplicateDurableCallError(
      id,
      existingOperation,
      requestedOperation
    );
  }
};

const callState = (
  call: CallRow
): Exclude<DurableOperationResult<unknown>, { status: 'not_found' }> => {
  if (call.status === 'pending') {
    return {
      status: 'pending',
      attempt: call.attempt,
      nextAttemptAt: call.next_attempt_at,
      lastError: call.last_error,
    };
  }

  if (call.status === 'failed') {
    return {
      status: 'failed',
      attempt: call.attempt,
      error: {
        name: call.last_error_name ?? 'Error',
        message: call.last_error ?? 'Durable operation failed',
      },
    };
  }

  if (call.result === null) {
    throw new Error(`Completed durable call "${call.id}" has no result`);
  }

  return { status: 'completed', result: deserialize(call.result) };
};

const callRecord = (sql: SqlStorage, call: CallRow): UntypedRecord => {
  const state = callState(call);

  return {
    id: call.id,
    name: call.operation,
    generation: call.generation_id,
    createdAt: call.created_at,
    state:
      state.status === 'pending'
        ? {
            ...state,
            memoized: memoizedKeys(
              sql,
              { ...callsTable, channel: call.channel },
              call.id,
              call.generation_id
            ),
          }
        : state,
  };
};

const operationEntity = (call: CallRow): OperationLifecycleEntity => ({
  entityKind: 'operation',
  operation: call.operation,
  id: call.id,
  generation: call.generation_id,
});

class DurabilityCore<Handlers extends HandlerMap> {
  readonly #engine: Engine;
  readonly #channel: string;
  readonly #table: DurableTable;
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
      config.onLifecycleEvent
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
    registerTrackedSource(this, this.#trackedSource());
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

  #trackedSource(): UntypedSource {
    const sql = this.#engine.sql;

    return {
      get: async (id) => {
        const call = readCall(sql, this.#channel, id);

        return call && callRecord(sql, call);
      },
      list: async ({ limit, cursor, status, name }) => {
        const page = listCreated(sql, this.#table, 'operation', {
          limit,
          after: cursor,
          status,
          name,
        });

        const records = v
          .parse(v.array(callRowSchema), page.rows)
          .map((call) => callRecord(sql, call));

        return page.next === undefined
          ? { records }
          : { records, cursor: page.next };
      },
      watch: (id, listener) =>
        this.#engine.watch(this.#table, id, () => listener()),
    };
  }

  async #runDue(now: number): Promise<void> {
    const due = v.parse(
      v.array(v.object({ id: v.string() })),
      this.#engine.sql
        .exec(
          `SELECT id FROM durability_calls
           WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC
           LIMIT 100`,
          this.#channel,
          now
        )
        .toArray()
    );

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

    const { inserted, winner } = await this.#engine.transaction((sql) => {
      const created =
        sql
          .exec(
            `INSERT INTO durability_calls
               (id, channel, operation, payload, status, attempt,
                next_attempt_at, created_at, generation_id)
             VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
             ON CONFLICT(channel, id) DO NOTHING
             RETURNING id`,
            key,
            this.#channel,
            input.operation,
            payload,
            now,
            now,
            generation
          )
          .toArray().length > 0;

      const current = readCall(sql, this.#channel, key);

      if (!current) {
        throw new Error(`Durable call "${input.id}" was not persisted`);
      }

      assertOperation(input.id, current.operation, input.operation);

      // Reuse is idempotent only for the same data; anything else is a caller
      // bug that would otherwise be dropped silently.
      if (!created && canonical(current.payload) !== canonical(payload)) {
        throw new DuplicateDurablePayloadError(input.id, input.operation);
      }

      return { inserted: created, winner: current };
    });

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

          const timestamp = Date.now();

          const updated = updateAttempt(
            this.#engine.sql,
            this.#table,
            { key: call.id, generation: call.generation_id, attempt },
            `status = 'completed', result = ?, last_error = NULL,
             last_error_name = NULL, completed_at = ?`,
            serialized,
            timestamp
          );

          return updated ? timestamp : undefined;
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
