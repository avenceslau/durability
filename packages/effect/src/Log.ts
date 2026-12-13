import {
  DurabilityLog,
  maxLogBytes,
  type DurabilityLogConfig,
  type EnqueueResult,
  type LoadSnapshot,
  type LogAppendInput,
  type LogBounds,
  type LogColdStorage,
  type LogLease,
  type LogLeaseOptions,
  type LogLeaseReadOptions,
  type LogPage,
  type LogReadOptions,
  type LogRecord,
  type LogRetention,
  type LogSegment,
} from 'durability';
import { Effect, Exit, Option, Stream } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  isReadonlyArray,
  registerRawHandle,
  stripTransientContext,
  tryDurabilityPromise,
  type AttemptServices,
} from './internal/bridge.js';

export { maxLogBytes };

export type {
  EnqueueResult,
  LoadSnapshot,
  LogAppendInput,
  LogBounds,
  LogLease,
  LogLeaseReadOptions,
  LogPage,
  LogReadOptions,
  LogRecord,
  LogRetention,
  LogSegment,
};

/** Row shape returned by `EffectLog.leases`. */
export type LogLeaseRow = Awaited<ReturnType<DurabilityLog['leases']>>[number];

/** Phantom type marker allowing `Log.make` to fix `Body` while still inferring callback services. */
export interface LogBody<Body> {
  readonly _body?: Body;
}

/** Declares the record body type for `Log.make` without disabling service inference. */
export const body = <Body>(): LogBody<Body> => ({});

/** Effectful cold-storage adapter for `Log.make`. */
export interface EffectLogColdStorage<
  Body,
  WE = never,
  WR = never,
  RE = never,
  RR = never,
> {
  readonly write: (segment: LogSegment<Body>) => Effect.Effect<string, WE, WR>;
  readonly read: (
    locator: string
  ) => Effect.Effect<LogRecord<Body>[] | undefined, RE, RR>;
}

/** Lease configuration for `Log.make` with an Effectful `onPoison` handler. */
export type EffectLogLeaseOptions<Body, PE = never, PR = never> = Omit<
  LogLeaseOptions,
  'onPoison'
> & {
  readonly onPoison?:
    | ((lease: LogLease<Body>) => Effect.Effect<void, PE, PR>)
    | undefined;
};

/** Configuration for `Log.make`. */
export type LogConfig<
  Body = unknown,
  WE = never,
  WR = never,
  RE = never,
  RR = never,
  PE = never,
  PR = never,
> = Omit<
  Extract<DurabilityLogConfig<Body>, { scheduler: unknown }>,
  'scheduler' | 'context' | 'cold' | 'leases'
> & {
  /** Optional phantom body marker created with `Log.body<MyBody>()`. */
  readonly body?: LogBody<Body> | undefined;
  readonly cold?: EffectLogColdStorage<Body, WE, WR, RE, RR> | undefined;
  readonly leases?: EffectLogLeaseOptions<Body, PE, PR> | undefined;
};

/** Options for `EffectLog.stream`; `from` defaults to the log's oldest readable offset. */
export type LogStreamOptions = Omit<LogReadOptions, 'from'> & {
  readonly from?: number | undefined;
};

/** Options for `EffectLog.withLease`. */
export type LogWithLeaseOptions = LogLeaseReadOptions & {
  /** Most records to claim. */
  readonly limit?: number | undefined;
};

/** Effect facade over `DurabilityLog`. */
export interface EffectLog<Body = unknown> {
  /** Underlying `DurabilityLog` instance for migrations or interop. */
  readonly raw: DurabilityLog<Body>;
  /**
   * Appends one record or a batch. `EnqueueResult` stays in the success
   * channel so definite rejections remain distinguishable from uncertain
   * storage failures.
   */
  readonly append: (
    records: LogAppendInput<Body> | ReadonlyArray<LogAppendInput<Body>>
  ) => Effect.Effect<EnqueueResult<number[]>, DurabilityError>;
  /** Reads records starting from `options.from`. */
  readonly read: (
    options: LogReadOptions
  ) => Effect.Effect<LogPage<Body>, DurabilityError>;
  /**
   * Reads pages from `options.from`, or from `bounds.oldestOffset` when `from`
   * is omitted, until the log has no records beyond the last page. A
   * `LogTruncated` failure ends the stream.
   */
  readonly stream: (
    options?: LogStreamOptions
  ) => Stream.Stream<LogRecord<Body>, DurabilityError>;
  /** Returns the log's readable, hot, and next offset bounds. */
  readonly bounds: Effect.Effect<LogBounds, DurabilityError>;
  /** Returns the committed offset for `consumer`, or `None` before its first commit. */
  readonly cursor: (
    consumer: string
  ) => Effect.Effect<Option.Option<number>, DurabilityError>;
  /** Persists `consumer`'s committed offset. */
  readonly commit: (
    consumer: string,
    offset: number
  ) => Effect.Effect<void, DurabilityError>;
  /** Returns all committed consumer cursors. */
  readonly cursors: Effect.Effect<Record<string, number>, DurabilityError>;
  /** Applies retention (flushing to cold storage if configured) and returns removed record count. */
  readonly trim: Effect.Effect<number, DurabilityError>;
  /** Discards up to `limit` hot records strictly below `offset`. */
  readonly discardBefore: (
    offset: number,
    limit?: number
  ) => Effect.Effect<number, DurabilityError>;
  /** Forgets cold segments whose `lastOffset` is strictly below `offset`. */
  readonly forgetColdBefore: (
    offset: number
  ) => Effect.Effect<number, DurabilityError>;
  /** Claims the next unleased range for `consumer`, or `None` if none is available. */
  readonly lease: (
    consumer: string,
    limit?: number,
    options?: LogLeaseReadOptions
  ) => Effect.Effect<Option.Option<LogLease<Body>>, DurabilityError>;
  /**
   * Claims the next range for `consumer` and runs `use` with it. The claim is
   * uninterruptible so an interrupt cannot strand a lease. Acks the lease
   * when `use` succeeds; an ack failure fails the Effect. Nacks the lease when
   * `use` fails, dies, or is interrupted, ignoring nack failures and keeping
   * the original cause. Returns `None` without running `use` when no range is
   * available.
   */
  readonly withLease: <A, E, R>(
    consumer: string,
    use: (lease: LogLease<Body>) => Effect.Effect<A, E, R>,
    options?: LogWithLeaseOptions
  ) => Effect.Effect<Option.Option<A>, E | DurabilityError, R>;
  /** Acknowledges a leased batch. */
  readonly ack: (
    consumer: string,
    batchId: string
  ) => Effect.Effect<void, DurabilityError>;
  /** Releases a leased batch for redelivery. */
  readonly nack: (
    consumer: string,
    batchId: string
  ) => Effect.Effect<void, DurabilityError>;
  /** Lists active/pending/settled leases for `consumer`. */
  readonly leases: (
    consumer: string
  ) => Effect.Effect<LogLeaseRow[], DurabilityError>;
  /** Reads the current advisory load snapshot for this log instance. */
  readonly load: Effect.Effect<LoadSnapshot, DurabilityError>;
}

/**
 * Creates an Effect-wrapped `DurabilityLog` attached to the `Scheduler`
 * service in context.
 *
 * `cold.write`, `cold.read`, and `leases.onPoison` capture their services once
 * at construction time and run each invocation under a fresh `Scope` and root
 * tracing span.
 */
export const make = <
  Body = unknown,
  WE = never,
  WR = never,
  RE = never,
  RR = never,
  PE = never,
  PR = never,
>(
  config: LogConfig<Body, WE, WR, RE, RR, PE, PR> = {}
): Effect.Effect<
  EffectLog<Body>,
  never,
  Scheduler | AttemptServices<WR | RR | PR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<WR | RR | PR>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { body: _body, cold, leases, ...rest } = config;

    const logConfig: DurabilityLogConfig<Body> = {
      ...rest,
      scheduler: scheduler.raw,
    };

    if (cold !== undefined) {
      const rawCold: LogColdStorage<Body> = {
        write: (segment) =>
          executeAttempt(
            runner,
            captured,
            { kind: 'log_cold', name: 'write' },
            {
              'durability.entity': 'log_cold',
              'durability.name': 'write',
            },
            Effect.suspend(() => cold.write(segment))
          ),
        read: (locator) =>
          executeAttempt(
            runner,
            captured,
            { kind: 'log_cold', name: 'read', id: locator },
            {
              'durability.entity': 'log_cold',
              'durability.name': 'read',
              'durability.id': locator,
            },
            Effect.suspend(() => cold.read(locator))
          ),
      };

      logConfig.cold = rawCold;
    }

    if (leases !== undefined) {
      const { onPoison, ...leaseRest } = leases;
      const rawLeases: LogLeaseOptions = { ...leaseRest };

      if (onPoison !== undefined) {
        rawLeases.onPoison = (lease) =>
          executeAttempt(
            runner,
            captured,
            {
              kind: 'log_poison',
              name: lease.consumer,
              id: lease.batchId,
              attempt: lease.attempt,
            },
            {
              'durability.entity': 'log_poison',
              'durability.name': lease.consumer,
              'durability.id': lease.batchId,
              'durability.attempt': lease.attempt,
            },
            Effect.suspend(() =>
              // SAFETY: this `DurabilityLog<Body>` only appends and leases
              // records of type `Body`.
              onPoison(lease as LogLease<Body>)
            )
          );
      }

      logConfig.leases = rawLeases;
    }

    const raw = new DurabilityLog<Body>(logConfig);

    const read = (
      options: LogReadOptions
    ): Effect.Effect<LogPage<Body>, DurabilityError> =>
      tryDurabilityPromise('log.read', () => raw.read(options));

    const lease = (
      consumer: string,
      limit?: number,
      options?: LogLeaseReadOptions
    ): Effect.Effect<Option.Option<LogLease<Body>>, DurabilityError> =>
      tryDurabilityPromise('log.lease', () =>
        raw.lease(consumer, limit, options)
      ).pipe(Effect.map(Option.fromUndefinedOr));

    const bounds: Effect.Effect<LogBounds, DurabilityError> =
      tryDurabilityPromise('log.bounds', () => raw.bounds());

    const ack = (
      consumer: string,
      batchId: string
    ): Effect.Effect<void, DurabilityError> =>
      tryDurabilityPromise('log.ack', () => raw.ack(consumer, batchId));

    const nack = (
      consumer: string,
      batchId: string
    ): Effect.Effect<void, DurabilityError> =>
      tryDurabilityPromise('log.nack', () => raw.nack(consumer, batchId));

    const handle: EffectLog<Body> = {
      raw,
      append: (records) =>
        tryDurabilityPromise('log.append', () => {
          const input = isReadonlyArray(records) ? [...records] : records;

          return raw.append(input);
        }),
      read,
      stream: (options) => {
        const paginateFrom = (start: number) =>
          Stream.paginate(start, (from) => {
            const pageOptions: LogReadOptions = { from };

            if (options?.limit !== undefined) {
              pageOptions.limit = options.limit;
            }

            if (options?.maxBytes !== undefined) {
              pageOptions.maxBytes = options.maxBytes;
            }

            return read(pageOptions).pipe(
              Effect.map(
                (page) =>
                  [
                    page.records,
                    page.lag > 0 && page.nextOffset > from
                      ? Option.some(page.nextOffset)
                      : Option.none(),
                  ] as const
              )
            );
          });

        if (options?.from !== undefined) {
          return paginateFrom(options.from);
        }

        return Stream.unwrap(
          Effect.map(bounds, (b) => paginateFrom(b.oldestOffset))
        );
      },
      bounds,
      cursor: (consumer) =>
        tryDurabilityPromise('log.cursor', () => raw.cursor(consumer)).pipe(
          Effect.map(Option.fromUndefinedOr)
        ),
      commit: (consumer, offset) =>
        tryDurabilityPromise('log.commit', () => raw.commit(consumer, offset)),
      cursors: tryDurabilityPromise('log.cursors', () => raw.cursors()),
      trim: tryDurabilityPromise('log.trim', () => raw.trim()),
      discardBefore: (offset, limit) =>
        tryDurabilityPromise('log.discardBefore', () =>
          raw.discardBefore(offset, limit)
        ),
      forgetColdBefore: (offset) =>
        tryDurabilityPromise('log.forgetColdBefore', () =>
          raw.forgetColdBefore(offset)
        ),
      lease,
      withLease: (consumer, use, options) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const leaseOptions: LogLeaseReadOptions = {};

            if (options?.maxBytes !== undefined) {
              leaseOptions.maxBytes = options.maxBytes;
            }

            const claimed = yield* lease(
              consumer,
              options?.limit,
              leaseOptions
            );

            if (Option.isNone(claimed)) {
              return Option.none();
            }

            const { batchId } = claimed.value;

            const exit = yield* Effect.exit(
              restore(Effect.suspend(() => use(claimed.value)))
            );

            if (Exit.isFailure(exit)) {
              yield* nack(consumer, batchId).pipe(Effect.ignore);

              return yield* Effect.failCause(exit.cause);
            }

            yield* ack(consumer, batchId);

            return Option.some(exit.value);
          })
        ),
      ack,
      nack,
      leases: (consumer) =>
        tryDurabilityPromise('log.leases', () => raw.leases(consumer)),
      load: tryDurabilityPromise('log.load', () => raw.load()),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
