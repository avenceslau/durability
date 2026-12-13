import type {
  betterResultCodec,
  defineTransform,
  retry,
  timeout,
} from '@durability/transforms';
import type {
  AnyDurabilitySocket,
  DurabilitySocketClient,
  SocketConnection,
} from 'durability/client';
import {
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
  DurableAlarmTimeoutError,
  DurableAttemptTimeoutError,
  DurableMemoLimitError,
  DurableMemoSerializationError,
  FanoutEnqueueError,
  FanoutSettlementError,
  LogAppendError,
  LogLeaseError,
  LogTruncatedError,
  NonRetryableError,
  RetryAfterError,
  RoutingError,
  type DurabilityContext,
  type DurableMemoize,
} from 'durability';
import {
  Cause,
  Context,
  Data,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
  Tracer,
} from 'effect';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from 'vitest';
import {
  contextFor,
  FakeStorage,
  FakeWebSocket,
  socketContextFor,
} from '../../durability/src/test-fakes.js';
import {
  Alarms,
  AttemptRunner,
  DurabilityError,
  fromDurabilityCause,
  Log,
  Operations,
  Scheduler,
  Socket,
  TopologyInvalidReason,
  event,
  type AttemptInfo,
  type AttemptRunnerService,
  type DurabilityErrorReason,
} from './index.js';
import {
  assertAllowedNames,
  executeAttempt,
  stripTransientContext,
  toEpochMillis,
  toPeriodMillis,
} from './internal/bridge.js';
import { wrapMemoize } from './Memoize.js';
import type { EffectRoutingClient } from './Routing.js';

class TransientError extends Schema.TaggedError<TransientError>()(
  'TransientError',
  {
    detail: Schema.String,
  }
) {
  override get message(): string {
    return this.detail;
  }
}

class FatalError extends Schema.TaggedError<FatalError>()('FatalError', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }

  get isRetryable(): boolean {
    return false;
  }
}

class TodoNotFound extends Schema.TaggedError<TodoNotFound>(
  '@app/TodoNotFound'
)('TodoNotFound', {
  id: Schema.String,
}) {}

const QuotaExceeded = Data.TaggedError('QuotaExceeded')<{
  readonly limit: number;
}>;

const quotaExceeded = new QuotaExceeded({ limit: 3 });

class Greeter extends Context.Service<
  Greeter,
  { readonly greet: (name: string) => Effect.Effect<string> }
>()('@durability/effect/index.test/Greeter') {}

class Audit extends Context.Service<
  Audit,
  { readonly record: (entry: string) => Effect.Effect<void> }
>()('@durability/effect/index.test/Audit') {}

class AuthService extends Context.Service<
  AuthService,
  { readonly authenticate: (request: Request) => Effect.Effect<string> }
>()('@durability/effect/index.test/AuthService') {}

class LocalTag extends Context.Service<LocalTag, string>()(
  '@durability/effect/index.test/LocalTag'
) {}

const defaultRunner: AttemptRunnerService = {
  run: (_info, effect, context, options) =>
    Effect.runPromiseExitWith(context)(effect, options),
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : undefined;

describe('DurabilityError', () => {
  const nonRetryableCases: ReadonlyArray<
    readonly [DurabilityErrorReason['_tag'], unknown]
  > = [
    ['DuplicateCall', new DuplicateDurableCallError('c1', 'charge', 'refund')],
    ['DuplicatePayload', new DuplicateDurablePayloadError('c1', 'charge')],
    ['MemoLimit', new DurableMemoLimitError('too large')],
    ['MemoSerialization', new DurableMemoSerializationError('k')],
    ['LogAppend', new LogAppendError('Append requires at least one record')],
    ['FanoutEnqueue', new FanoutEnqueueError('batch rejected')],
    ['LogLease', new LogLeaseError('batch-1')],
    ['FanoutSettlement', new FanoutSettlementError('delivery-1')],
    ['Routing', new RoutingError('bad shard')],
    ['NonRetryable', new NonRetryableError('stop')],
    ['NonRetryable', new FatalError({ detail: 'bad payload' })],
    ['NonRetryable', { isRetryable: false, message: 'plain' }],
  ];

  it.each(nonRetryableCases)(
    'classifies a thrown value as a non-retryable %s reason',
    (tag, cause) => {
      const err = fromDurabilityCause('operations.run', cause);

      expect(err).toBeInstanceOf(DurabilityError);
      expect(err.reason).toMatchObject({ _tag: tag, isRetryable: false });
      expect(err.isRetryable).toBe(false);
      expect(err.cause).toBe(cause);
      expect(err.message).toBe(
        `Durability operations.run failed: ${err.reason.message}`
      );
    }
  );

  it('classifies LogTruncatedError with its offsets and narrows it with Effect.catchReason', async () => {
    const truncated = new LogTruncatedError(3, 10);
    const err = fromDurabilityCause('log.read', truncated);

    expect(err.reason).toMatchObject({
      _tag: 'LogTruncated',
      requestedOffset: 3,
      oldestOffset: 10,
      isRetryable: false,
    });
    expect(err.isRetryable).toBe(false);

    const program = (cause: unknown) =>
      Effect.fail(fromDurabilityCause('log.read', cause)).pipe(
        Effect.catchReason('DurabilityError', 'LogTruncated', (reason) =>
          Effect.succeed(reason.oldestOffset)
        )
      );

    expectTypeOf<ReturnType<typeof program>>().toEqualTypeOf<
      Effect.Effect<number, DurabilityError>
    >();

    expect(await Effect.runPromise(program(truncated))).toBe(10);

    const unmatched = await Effect.runPromiseExit(
      program(new Error('network blip'))
    );

    expect(failureOf(unmatched)?.reason).toMatchObject({ _tag: 'Unknown' });
  });

  it('classifies unknown thrown values as retryable Unknown reasons', () => {
    const transient = fromDurabilityCause(
      'operations.run',
      new Error('network blip')
    );

    expect(transient.reason).toMatchObject({ _tag: 'Unknown' });
    expect(transient.isRetryable).toBe(true);
    expect(transient.message).toBe(
      'Durability operations.run failed: network blip'
    );

    const nullProto: object = Object.create(null, {
      _tag: { value: 'NullProtoError', enumerable: true },
    });

    const nullProtoErr = fromDurabilityCause('operations.run', nullProto);

    expect(nullProtoErr.reason).toMatchObject({ _tag: 'Unknown' });
    expect(nullProtoErr.isRetryable).toBe(true);
    expect(nullProtoErr.message).toBe(
      'Durability operations.run failed: Unknown thrown value'
    );
  });

  it('tries a classifier before the built-in classes', () => {
    const cause = new Error('cycle');

    const err = fromDurabilityCause('topology.apply', cause, (thrown) =>
      thrown === cause
        ? new TopologyInvalidReason({ detail: 'cycle' })
        : undefined
    );

    expect(err.reason).toMatchObject({ _tag: 'TopologyInvalid' });
    expect(err.isRetryable).toBe(false);
    expect(
      fromDurabilityCause('topology.apply', new Error('x'), () => undefined)
        .reason
    ).toMatchObject({ _tag: 'Unknown' });
  });
});

describe('time and period conversion', () => {
  it('converts epoch millis, Date, DateTime.Utc, and DateTime.Zoned', () => {
    const ms = 1_750_000_000_000;

    expect(toEpochMillis(ms)).toBe(ms);
    expect(toEpochMillis(new Date(ms))).toBe(ms);
    expect(toEpochMillis(DateTime.makeUnsafe(ms))).toBe(ms);
    expect(
      toEpochMillis(DateTime.makeZonedUnsafe(ms, { timeZone: 'Asia/Tokyo' }))
    ).toBe(ms);
  });

  it('converts valid Duration.Input values and rejects non-positive or NaN periods', () => {
    expect(toPeriodMillis(5_000)).toBe(5_000);
    expect(toPeriodMillis('30 seconds')).toBe(30_000);
    expect(toPeriodMillis(Duration.minutes(2))).toBe(120_000);

    expect(() => toPeriodMillis(0)).toThrow(RangeError);
    expect(() => toPeriodMillis(-100)).toThrow(RangeError);
    expect(() => toPeriodMillis(Number.NaN)).toThrow(RangeError);
    expect(() => toPeriodMillis(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => toPeriodMillis(Duration.zero)).toThrow(RangeError);
    expect(() => toPeriodMillis(Duration.infinity)).toThrow(RangeError);
    expect(() => toPeriodMillis('0 seconds')).toThrow(RangeError);
  });

  it('validates Alarms.every static periods eagerly', () => {
    expect(() => Alarms.every(0, () => Effect.void)).toThrow(RangeError);

    expect(() =>
      Alarms.every({ active: '5 seconds', idle: Number.NaN }, () => Effect.void)
    ).toThrow(RangeError);

    const recurring = Alarms.every(
      { active: '5 seconds', idle: Duration.minutes(1) },
      () => Effect.void
    );

    expect(recurring.periods).toEqual({
      active: '5 seconds',
      idle: Duration.minutes(1),
    });

    expect(() =>
      Alarms.every({ constructor: 1_000 }, () => Effect.void)
    ).toThrow(RangeError);

    const durationKeyMap = Alarms.every(
      { '~effect/Duration': 1_000 },
      () => Effect.void
    );

    expect(durationKeyMap.periods).toEqual({ '~effect/Duration': 1_000 });
  });
});

describe('executeAttempt bridge', () => {
  it('rejects immediately without running a synchronous Effect when signal is already aborted', async () => {
    const controller = new AbortController();
    const timeoutError = new DurableAttemptTimeoutError('op', 100);
    controller.abort(timeoutError);

    let ran = false;

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'op', id: '1', attempt: 1 },
        {},
        Effect.sync(() => {
          ran = true;

          return 'done';
        }),
        controller.signal
      )
    ).rejects.toBe(timeoutError);

    expect(ran).toBe(false);
  });

  it('interrupts a live fiber, runs Scope and onInterrupt finalizers, and rejects with timeout error', async () => {
    const controller = new AbortController();
    const events: string[] = [];
    const started = Deferred.makeUnsafe<void>();
    const observedExits: Exit.Exit<unknown, unknown>[] = [];

    const spyRunner: AttemptRunnerService = {
      run: async (info, effect, context, options) => {
        const exit = await defaultRunner.run(info, effect, context, options);
        observedExits.push(exit);

        return exit;
      },
    };

    const promise = executeAttempt(
      spyRunner,
      Context.empty(),
      { kind: 'operation', name: 'hang', id: '1', attempt: 1 },
      {},
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            events.push('acquired');
          }),
          () =>
            Effect.sync(() => {
              events.push('released');
            })
        );

        yield* Deferred.succeed(started, undefined);

        return yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              events.push('interrupted');
            })
          )
        );
      }),
      controller.signal
    );

    await Effect.runPromise(Deferred.await(started));

    const timeoutError = new DurableAttemptTimeoutError('hang', 50);
    controller.abort(timeoutError);

    await expect(promise).rejects.toBe(timeoutError);
    expect(events).toEqual(['acquired', 'interrupted', 'released']);
    expect(observedExits).toHaveLength(1);
    const firstExit = observedExits[0]!;

    expect(Exit.isFailure(firstExit)).toBe(true);
    expect(
      Exit.isFailure(firstExit) ? Cause.hasInterrupts(firstExit.cause) : false
    ).toBe(true);
  });

  it('does not run a synchronous handler if signal aborts while an async AttemptRunner pauses', async () => {
    const controller = new AbortController();
    const timeoutError = new DurableAttemptTimeoutError('delayed', 50);
    const resumeRunner = Deferred.makeUnsafe<void>();
    let ran = false;

    const delayedRunner: AttemptRunnerService = {
      run: async (info, effect, context, options) => {
        await Effect.runPromise(Deferred.await(resumeRunner));

        return defaultRunner.run(info, effect, context, options);
      },
    };

    const promise = executeAttempt(
      delayedRunner,
      Context.empty(),
      { kind: 'operation', name: 'delayed', id: '1', attempt: 1 },
      {},
      Effect.sync(() => {
        ran = true;

        return 'should-not-run';
      }),
      controller.signal
    );

    controller.abort(timeoutError);
    await Effect.runPromise(Deferred.succeed(resumeRunner, undefined));

    await expect(promise).rejects.toBe(timeoutError);
    expect(ran).toBe(false);
  });

  it('rejects with the timeout error even if a Scope finalizer dies during timeout', async () => {
    const controller = new AbortController();
    const started = Deferred.makeUnsafe<void>();
    const timeoutError = new DurableAttemptTimeoutError('dying-finalizer', 50);

    const promise = executeAttempt(
      defaultRunner,
      Context.empty(),
      { kind: 'operation', name: 'dying-finalizer', id: '1', attempt: 1 },
      {},
      Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.void, () =>
          Effect.die(new Error('finalizer boom'))
        );
        yield* Deferred.succeed(started, undefined);

        return yield* Effect.never;
      }),
      controller.signal
    );

    await Effect.runPromise(Deferred.await(started));
    controller.abort(timeoutError);

    await expect(promise).rejects.toBe(timeoutError);
  });

  it('preserves plain RetryAfterError objects and keeps socket isRetryable=false errors unwrapped', async () => {
    let retryCaught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'rate', id: '1', attempt: 1 },
        {},
        Effect.fail({
          name: 'RetryAfterError',
          message: 'slow down',
          retryAfterMs: 12_000,
        })
      );
    } catch (err) {
      retryCaught = err;
    }

    expect(retryCaught).toBeInstanceOf(RetryAfterError);
    expect(retryCaught).toMatchObject({
      message: 'slow down',
      retryAfterMs: 12_000,
    });

    const authFailure = new FatalError({ detail: 'denied' });

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'socket_metadata', name: 'metadata' },
        {},
        Effect.fail(authFailure)
      )
    ).rejects.toBe(authFailure);

    let zeroRetryCaught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'rate', id: '1', attempt: 1 },
        {},
        Effect.fail({
          name: 'RetryAfterError',
          message: 'immediate',
          retryAfterMs: 0,
        })
      );
    } catch (err) {
      zeroRetryCaught = err;
    }

    expect(zeroRetryCaught).toBeInstanceOf(RetryAfterError);
    expect(zeroRetryCaught).toMatchObject({
      message: 'immediate',
      retryAfterMs: 0,
    });

    const nullProtoFailure: object = Object.create(null, {
      _tag: { value: 'NullProtoFailure', enumerable: true },
    });

    let nullProtoCaught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'null-proto', id: '1', attempt: 1 },
        {},
        Effect.fail(nullProtoFailure)
      );
    } catch (err) {
      nullProtoCaught = err;
    }

    expect(nullProtoCaught).toBeInstanceOf(Error);
    expect(nullProtoCaught).toMatchObject({
      name: 'NullProtoFailure',
      message: 'Unknown thrown value',
    });
  });

  it('rejects reserved facade and Thenable names before constructing helpers', () => {
    const reserved = new Set(['alarm', 'purgeBefore']);

    expect(() => assertAllowedNames('Operations', ['then'], reserved)).toThrow(
      '"then" is reserved by Operations'
    );
    expect(() => assertAllowedNames('Operations', ['raw'], reserved)).toThrow(
      '"raw" is reserved by Operations'
    );
    expect(() =>
      assertAllowedNames('Operations', ['__proto__'], reserved)
    ).toThrow('"__proto__" is reserved by Operations');
    expect(() =>
      assertAllowedNames('Operations', ['purgeBefore'], reserved)
    ).toThrow('"purgeBefore" is reserved by Operations');
    expect(() =>
      assertAllowedNames('Operations', ['charge'], reserved)
    ).not.toThrow();
  });

  it('rejects (never resolves undefined) when aborted for cancel or purge', async () => {
    const controller = new AbortController();
    const started = Deferred.makeUnsafe<void>();

    const promise = executeAttempt(
      defaultRunner,
      Context.empty(),
      { kind: 'alarm', name: 'sweep', id: 'sweep', attempt: 1 },
      {},
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);

        return yield* Effect.never;
      }),
      controller.signal
    );

    await Effect.runPromise(Deferred.await(started));
    const cancelReason = new Error('Alarm canceled');
    controller.abort(cancelReason);

    await expect(promise).rejects.toBe(cancelReason);
  });

  it('maps isRetryable=false to NonRetryableError preserving name, message, and cause', async () => {
    const fatal = new FatalError({ detail: 'invalid customer' });

    let caught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'charge', id: '1', attempt: 1 },
        {},
        Effect.fail(fatal)
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NonRetryableError);
    expect(caught).toMatchObject({
      name: 'FatalError',
      message: 'invalid customer',
    });
    expect(
      caught instanceof NonRetryableError
        ? Object.getOwnPropertyDescriptor(caught, 'cause')?.value
        : undefined
    ).toBe(fatal);
  });

  it('passes RetryAfterError and native NonRetryableError through unchanged', async () => {
    const retryAfter = new RetryAfterError('rate limited', 5_000);

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.fail(retryAfter)
      )
    ).rejects.toBe(retryAfter);

    const nativeNonRetryable = new NonRetryableError('stop');

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.fail(nativeNonRetryable)
      )
    ).rejects.toBe(nativeNonRetryable);
  });

  it('passes retryable typed errors and defects through and wraps plain tagged objects', async () => {
    const transient = new TransientError({ detail: 'try again' });

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.fail(transient)
      )
    ).rejects.toBe(transient);

    const memoDefect = new DurableMemoLimitError('memo too big');

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.die(memoDefect)
      )
    ).rejects.toBe(memoDefect);

    let plainCaught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.fail({ _tag: 'PlainFailure', message: 'oops' })
      );
    } catch (err) {
      plainCaught = err;
    }

    expect(plainCaught).toBeInstanceOf(Error);
    expect(plainCaught).toMatchObject({
      name: 'PlainFailure',
      message: 'oops',
    });
  });

  it('strips construction-time ParentSpan and creates root attempt spans', async () => {
    const capturedInfo: AttemptInfo[] = [];

    const spyRunner: AttemptRunnerService = {
      run: (info, effect, context, options) => {
        capturedInfo.push(info);

        return defaultRunner.run(info, effect, context, options);
      },
    };

    const capturedContext = await Effect.runPromise(
      Effect.withSpan('outer.request')(
        Effect.gen(function* () {
          const ctx = yield* Effect.context<never>();

          return stripTransientContext(ctx);
        })
      )
    );

    const parent = await executeAttempt(
      spyRunner,
      capturedContext,
      { kind: 'alarm', name: 'tick', id: 'tick', attempt: 2 },
      { 'durability.attempt': 2 },
      Effect.gen(function* () {
        const span = yield* Effect.currentParentSpan.pipe(Effect.option);

        return Option.isSome(span) && 'parent' in span.value
          ? { name: span.value.name, parent: span.value.parent }
          : undefined;
      })
    );

    expect(capturedInfo).toEqual([
      { kind: 'alarm', name: 'tick', id: 'tick', attempt: 2 },
    ]);
    expect(parent?.name).toBe('durability.alarm.tick');
    expect(Option.isNone(parent?.parent ?? Option.none())).toBe(true);
  });

  it('also maps DurableAlarmTimeoutError on abort', async () => {
    const controller = new AbortController();
    const alarmTimeout = new DurableAlarmTimeoutError('sweep', 100);
    controller.abort(alarmTimeout);

    await expect(
      executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'alarm', name: 'sweep', id: 'sweep', attempt: 1 },
        {},
        Effect.void,
        controller.signal
      )
    ).rejects.toBe(alarmTimeout);
  });
});

describe('wrapMemoize', () => {
  const makeFakeRawMemoize = () => {
    const store = new Map<string, string>();
    const running = new Set<string>();

    const raw: DurableMemoize = async <T>(
      key: string,
      callback: () => T | Promise<T>
    ): Promise<T> => {
      if (store.has(key)) {
        // SAFETY: tests only persist JSON-serialized values matching T.
        return JSON.parse(store.get(key)!) as T;
      }

      if (running.has(key)) {
        throw new Error(`Memo key "${key}" is already running`);
      }

      running.add(key);

      try {
        const value = await callback();
        const serialized = JSON.stringify(value);
        store.set(key, serialized);

        // SAFETY: JSON round-trip preserves T for JSON-serializable values.
        return JSON.parse(serialized) as T;
      } finally {
        running.delete(key);
      }
    };

    return { raw, store, running };
  };

  it('runs Effect on miss with call-site services and replays without re-running on hit', async () => {
    const { raw } = makeFakeRawMemoize();
    const memoize = wrapMemoize(raw);
    let runs = 0;

    const program = Effect.gen(function* () {
      const first = yield* memoize(
        'step',
        Effect.gen(function* () {
          runs += 1;
          const tag = yield* LocalTag;

          return { tag, runs };
        })
      );

      const second = yield* memoize(
        'step',
        Effect.sync(() => {
          runs += 1;

          return { tag: 'unused', runs };
        })
      );

      return { first, second };
    }).pipe(Effect.provideService(LocalTag, 'from-call-site'));

    const result = await Effect.runPromise(program);

    expect(result.first).toEqual({ tag: 'from-call-site', runs: 1 });
    expect(result.second).toEqual({ tag: 'from-call-site', runs: 1 });
    expect(runs).toBe(1);
  });

  it('restores exact typed failure and defect without persisting anything', async () => {
    const { raw, store } = makeFakeRawMemoize();
    const memoize = wrapMemoize(raw);
    const fatal = new FatalError({ detail: 'bad step' });

    const failedExit = await Effect.runPromiseExit(
      memoize('fail-key', Effect.fail(fatal))
    );

    expect(Exit.isFailure(failedExit)).toBe(true);
    expect(
      Exit.isFailure(failedExit)
        ? Option.getOrUndefined(Cause.findErrorOption(failedExit.cause))
        : undefined
    ).toBe(fatal);

    expect(store.size).toBe(0);

    const defect = new Error('boom');

    const dieExit = await Effect.runPromiseExit(
      memoize('die-key', Effect.die(defect))
    );

    expect(Exit.isFailure(dieExit)).toBe(true);
    expect(
      Exit.isFailure(dieExit) ? Cause.squash(dieExit.cause) : undefined
    ).toBe(defect);

    expect(store.size).toBe(0);
  });

  it('interrupts inner fiber and settles raw memoize before allowing a retry on the same key', async () => {
    const { raw, running } = makeFakeRawMemoize();
    const memoize = wrapMemoize(raw);
    let interrupted = false;

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* memoize(
          'slow',
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              })
            )
          )
        ).pipe(Effect.timeoutOption('20 millis'));

        expect(running.has('slow')).toBe(false);

        return yield* memoize('slow', Effect.succeed('recovered'));
      })
    );

    expect(interrupted).toBe(true);
    expect(result).toBe('recovered');
  });

  it('does not start the Effect if interrupted before an async memoize invokes its callback', async () => {
    const release = Deferred.makeUnsafe<void>();
    let started = false;

    const asyncRaw: DurableMemoize = async <T>(
      _key: string,
      callback: () => T | Promise<T>
    ): Promise<T> => {
      await Effect.runPromise(Deferred.await(release));

      return callback();
    };

    const memoize = wrapMemoize(asyncRaw);

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          memoize(
            'late',
            Effect.sync(() => {
              started = true;

              return 'value';
            })
          )
        );

        yield* Effect.yieldNow;

        const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));

        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, undefined);

        return yield* Fiber.join(interrupting);
      })
    );

    expect(started).toBe(false);
    expect(outcome).toBeUndefined();
  });

  it('surfaces native memoize errors as DurabilityError with matching retryability', async () => {
    const limitErr = new DurableMemoLimitError('too big');

    const failingRaw: DurableMemoize = async () => {
      throw limitErr;
    };

    const memoize = wrapMemoize(failingRaw);

    const exit = await Effect.runPromiseExit(
      memoize('big', Effect.succeed('x'))
    );

    expect(Exit.isFailure(exit)).toBe(true);

    const err = Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;

    expect(err).toBeInstanceOf(DurabilityError);
    expect(err).toMatchObject({
      method: 'memoize',
      cause: limitErr,
      isRetryable: false,
    });
  });
});

describe('type inference', () => {
  it('infers Operations payloads, results, and union of handler/lifecycle requirements', () => {
    const makeOps = () =>
      Operations.make({
        handlers: {
          greet: (
            call: Operations.EffectDurableCall<{ readonly name: string }>
          ) =>
            Effect.gen(function* () {
              const greeter = yield* Greeter;
              yield* Effect.acquireRelease(Effect.void, () => Effect.void);

              return yield* greeter.greet(call.payload.name);
            }),
          double: (call: Operations.EffectDurableCall<number>) =>
            Effect.succeed(call.payload * 2),
        },
        onLifecycleEvent: (lifecycleEvent) =>
          Audit.use((audit) => audit.record(lifecycleEvent.type)),
      });

    type MakeEffect = ReturnType<typeof makeOps>;

    type Ops = Effect.Success<MakeEffect>;

    expectTypeOf<Effect.Error<MakeEffect>>().toEqualTypeOf<never>();
    expectTypeOf<Effect.Services<MakeEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | Greeter | Audit
    >();
    expectTypeOf<Ops['greet']>().toBeCallableWith({
      id: '1',
      payload: { name: 'Ada' },
    });
    expectTypeOf<Ops['double']>().toBeCallableWith({ id: '2', payload: 21 });
    expectTypeOf<ReturnType<Ops['double']['getResult']>>().toEqualTypeOf<
      Effect.Effect<
        | { status: 'not_found' }
        | {
            status: 'pending';
            attempt: number;
            nextAttemptAt: number;
            lastError: string | null;
          }
        | { status: 'completed'; result: number }
        | {
            status: 'failed';
            attempt: number;
            error: { name: string; message: string };
          },
        DurabilityError
      >
    >();
  });

  it('infers Alarms names, recurring activity levels, cancel Effect property, and requirements', () => {
    const makeAlarms = () =>
      Alarms.make({
        activity: (): 'active' | 'idle' => 'active',
        handlers: {
          expire: () => Audit.use((audit) => audit.record('expire')),
          sweep: Alarms.every(
            { active: '5 seconds', idle: Duration.minutes(1) },
            ({ level }) => {
              expectTypeOf(level).toEqualTypeOf<'active' | 'idle'>();

              return Greeter.use((greeter) =>
                greeter.greet(level).pipe(Effect.asVoid)
              );
            }
          ),
        },
      });

    type MakeEffect = ReturnType<typeof makeAlarms>;

    type AlarmHandle = Effect.Success<MakeEffect>;

    expectTypeOf<Effect.Error<MakeEffect>>().toEqualTypeOf<never>();
    expectTypeOf<Effect.Services<MakeEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | Audit | Greeter
    >();
    expectTypeOf<AlarmHandle['expire']['cancel']>().toEqualTypeOf<
      Effect.Effect<boolean, DurabilityError>
    >();
    expectTypeOf<AlarmHandle['raiseActivity']>().toBeCallableWith('active');
  });

  it('infers Socket Encoded client inputs vs Type server inputs, metadata, and durability/client compatibility', () => {
    const makeSocket = (ctx: Socket.DurabilitySocketContext) =>
      Socket.make(ctx, {
        metadata: (request) =>
          AuthService.use((auth) => auth.authenticate(request)),
        inbound: {
          doubleFromString: {
            input: Schema.toStandardSchemaV1(Schema.FiniteFromString),
            handle: (n, call: Socket.SocketCall<string>) => {
              expectTypeOf(n).toEqualTypeOf<number>();
              expectTypeOf(call.metadata).toEqualTypeOf<string>();

              return Greeter.use((greeter) =>
                greeter.greet(`${call.metadata}:${n * 2}`)
              );
            },
          },
          ping: {
            input: Schema.toStandardSchemaV1(Schema.Undefined),
            handle: () => Effect.succeed('pong' as const),
          },
        },
        outbound: {
          note: event<{ readonly text: string }>(),
        },
      });

    type MakeEffect = ReturnType<typeof makeSocket>;

    type Sock = Effect.Success<MakeEffect>;

    expectTypeOf<Effect.Error<MakeEffect>>().toEqualTypeOf<never>();
    expectTypeOf<Effect.Services<MakeEffect>>().toEqualTypeOf<
      Greeter | AuthService
    >();
    expectTypeOf<Sock>().toExtend<AnyDurabilitySocket>();

    type ClientConn = SocketConnection<Sock>;

    expectTypeOf<ClientConn['rpc']['doubleFromString']>().toEqualTypeOf<
      (input: string) => Promise<string>
    >();
    expectTypeOf<ClientConn['rpc']['ping']>().toEqualTypeOf<
      () => Promise<'pong'>
    >();
    expectTypeOf<Sock['note']>().toEqualTypeOf<
      (payload: {
        readonly text: string;
      }) => Effect.Effect<void, DurabilityError>
    >();

    // Ensure DurabilitySocketClient accepts EffectSocket as its generic argument.
    type Client = DurabilitySocketClient<Sock>;

    expectTypeOf<ReturnType<Client['connect']>>().toEqualTypeOf<ClientConn>();
  });

  it('exposes Scheduler.layer with zero requirements when onAlarmRetry is omitted', () => {
    const buildLayer = (ctx: DurabilityContext) => Scheduler.layer(ctx);

    expectTypeOf<ReturnType<typeof buildLayer>>().toEqualTypeOf<
      Layer.Layer<Scheduler.Scheduler>
    >();

    const buildWithHook = (ctx: DurabilityContext) =>
      Scheduler.layer(ctx, {
        onAlarmRetry: (info) =>
          Audit.use((audit) => audit.record(`retry:${info.retryInMs}`)),
      });

    expectTypeOf<ReturnType<typeof buildWithHook>>().toEqualTypeOf<
      Layer.Layer<Scheduler.Scheduler, never, Audit>
    >();
  });

  it('allows AttemptRunner override via Layer.succeed', () => {
    const layer = Layer.succeed(AttemptRunner, defaultRunner);

    expectTypeOf(layer).toEqualTypeOf<
      Layer.Layer<typeof AttemptRunner.Identifier>
    >();
  });

  it('satisfies Scope elimination in handler signatures', () => {
    const makeScoped = () =>
      Operations.make({
        handlers: {
          scoped: () =>
            Effect.gen(function* () {
              yield* Effect.acquireRelease(Effect.void, () => Effect.void);

              return 'ok';
            }),
        },
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeScoped>>
    >().toEqualTypeOf<Scheduler.Scheduler>();
    expectTypeOf<Scope.Scope>().not.toEqualTypeOf<
      Effect.Services<ReturnType<typeof makeScoped>>
    >();
  });

  it('eliminates Tracer.ParentSpan from handler requirements', () => {
    const makeWithSpan = () =>
      Operations.make({
        handlers: {
          traced: () =>
            Effect.gen(function* () {
              const span = yield* Tracer.ParentSpan;

              return span.spanId;
            }),
        },
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeWithSpan>>
    >().toEqualTypeOf<Scheduler.Scheduler>();
  });

  it('treats plain objects as activity-level maps rather than DurationObject scalars in Alarms.every', () => {
    const scalar = Alarms.every(Duration.seconds(30), ({ level }) => {
      expectTypeOf(level).toEqualTypeOf<string | undefined>();

      return Effect.void;
    });

    const mapped = Alarms.every({ seconds: 30 }, ({ level }) => {
      expectTypeOf(level).toEqualTypeOf<'seconds'>();

      return Effect.void;
    });

    expectTypeOf(scalar.levels).toEqualTypeOf<readonly never[] | undefined>();
    expectTypeOf(mapped.levels).toEqualTypeOf<
      readonly 'seconds'[] | undefined
    >();
  });

  it('extracts services across union of one-shot and Alarms.every handlers', () => {
    const makeUnionAlarm = (useRecurring: boolean) =>
      Alarms.make({
        handlers: {
          work: useRecurring
            ? Alarms.every('1 minute', () =>
                Greeter.use((g) => g.greet('recurring').pipe(Effect.asVoid))
              )
            : () => Audit.use((a) => a.record('oneshot')),
        },
      });

    expectTypeOf<
      Effect.Services<ReturnType<typeof makeUnionAlarm>>
    >().toEqualTypeOf<Scheduler.Scheduler | Greeter | Audit>();
  });

  it('keeps numeric handler keys and strips symbol keys across facades, raw handles, and socket client types', () => {
    const sym = Symbol('ignored');

    const makeNumericOps = () =>
      Operations.make({
        handlers: {
          foo: (call: Operations.EffectDurableCall<number>) =>
            Effect.succeed(call.payload + 1),
          7: (call: Operations.EffectDurableCall<string>) =>
            Greeter.use((g) => g.greet(call.payload)),
          [sym]: () => Audit.use((a) => a.record('ignored')),
        },
        methods: {
          7: { attemptTimeoutMs: 1000 },
        },
        onLifecycleEvent: (lifecycleEvent) => {
          if (lifecycleEvent.type === 'registered') {
            expectTypeOf(lifecycleEvent.operation).toEqualTypeOf<'foo' | '7'>();
          }

          return Effect.void;
        },
      });

    const makeAllNumericOps = () =>
      Operations.make({
        handlers: {
          7: (call: Operations.EffectDurableCall<string>) =>
            Greeter.use((g) => g.greet(call.payload)),
        },
        methods: {
          7: { attemptTimeoutMs: 1000 },
        },
        onLifecycleEvent: (lifecycleEvent) => {
          if (lifecycleEvent.type === 'registered') {
            expectTypeOf(lifecycleEvent.operation).toEqualTypeOf<'7'>();
          }

          return Effect.void;
        },
      });

    type OpsEffect = ReturnType<typeof makeNumericOps>;

    type OpsHandle = Effect.Success<OpsEffect>;

    expectTypeOf<Effect.Services<OpsEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | Greeter
    >();
    expectTypeOf<
      Effect.Services<ReturnType<typeof makeAllNumericOps>>
    >().toEqualTypeOf<Scheduler.Scheduler | Greeter>();
    expectTypeOf<OpsHandle[7]>().toBeCallableWith({
      id: '1',
      payload: 'seven',
    });
    expectTypeOf<
      Extract<keyof OpsHandle['raw'], typeof sym>
    >().toEqualTypeOf<never>();

    const makeNumericAlarms = () =>
      Alarms.make({
        handlers: {
          7: () => Audit.use((a) => a.record('seven')),
          [sym]: () =>
            Greeter.use((g) => g.greet('ignored').pipe(Effect.asVoid)),
        },
        methods: {
          7: { attemptTimeoutMs: 1000 },
        },
      });

    type AlarmsEffect = ReturnType<typeof makeNumericAlarms>;

    expectTypeOf<Effect.Services<AlarmsEffect>>().toEqualTypeOf<
      Scheduler.Scheduler | Audit
    >();
    expectTypeOf<Effect.Success<AlarmsEffect>[7]['cancel']>().toEqualTypeOf<
      Effect.Effect<boolean, DurabilityError>
    >();

    const makeSymSocket = (ctx: Socket.DurabilitySocketContext) =>
      Socket.make(ctx, {
        inbound: {
          7: {
            input: Schema.toStandardSchemaV1(Schema.FiniteFromString),
            handle: (n) => {
              expectTypeOf(n).toEqualTypeOf<number>();

              return Greeter.use((g) => g.greet(String(n)));
            },
          },
          [sym]: {
            input: Schema.toStandardSchemaV1(Schema.Undefined),
            handle: () => Audit.use((a) => a.record('ignored')),
          },
        },
        outbound: {
          7: event<string>(),
          [sym]: event<string>(),
        },
      });

    type SockEffect = ReturnType<typeof makeSymSocket>;

    type SockHandle = Effect.Success<SockEffect>;

    type Conn = SocketConnection<SockHandle>;

    expectTypeOf<Effect.Services<SockEffect>>().toEqualTypeOf<Greeter>();
    expectTypeOf<SockHandle[7]>().toEqualTypeOf<
      (payload: string) => Effect.Effect<void, DurabilityError>
    >();
    expectTypeOf<keyof Conn['rpc']>().toEqualTypeOf<7>();
    expectTypeOf<
      Extract<keyof SockHandle['raw'], typeof sym>
    >().toEqualTypeOf<never>();
    expectTypeOf<
      Extract<keyof Conn['on'], typeof sym>
    >().toEqualTypeOf<never>();
  });
});

describe('type inference for Effect Schema sockets and routing transforms', () => {
  it('infers Encoded client inputs and Type handler inputs from direct Effect Schemas', () => {
    const makeSocket = (ctx: Socket.DurabilitySocketContext) =>
      Socket.make(ctx, {
        inbound: {
          double: {
            input: Schema.FiniteFromString,
            handle: (n) => {
              expectTypeOf(n).toEqualTypeOf<number>();

              return Effect.succeed(n * 2);
            },
          },
          create: {
            input: Schema.Struct({ title: Schema.String }),
            handle: (todo) => {
              expectTypeOf(todo).toEqualTypeOf<{ readonly title: string }>();

              return Effect.succeed(todo.title.length);
            },
          },
          ping: {
            input: Schema.Void,
            handle: () => Effect.succeed('pong' as const),
          },
          standard: {
            input: Schema.toStandardSchemaV1(Schema.FiniteFromString),
            handle: (n) => {
              expectTypeOf(n).toEqualTypeOf<number>();

              return Effect.succeed(n + 1);
            },
          },
        },
        outbound: {},
      });

    type Sock = Effect.Success<ReturnType<typeof makeSocket>>;

    type Conn = SocketConnection<Sock>;

    expectTypeOf<Sock>().toExtend<AnyDurabilitySocket>();
    expectTypeOf<Conn['rpc']['double']>().toEqualTypeOf<
      (input: string) => Promise<number>
    >();
    expectTypeOf<Conn['rpc']['create']>().toEqualTypeOf<
      (input: { readonly title: string }) => Promise<number>
    >();
    expectTypeOf<Conn['rpc']['standard']>().toEqualTypeOf<
      (input: string) => Promise<number>
    >();
  });

  it('accepts DateTime.Zoned wherever a TimestampInput is expected', () => {
    type AlarmHandle = Effect.Success<
      ReturnType<
        typeof Alarms.make<{ readonly expire: () => Effect.Effect<void> }>
      >
    >;

    expectTypeOf<AlarmHandle['expire']>().toBeCallableWith(
      DateTime.makeZonedUnsafe(0, { timeZone: 'UTC' })
    );
    expectTypeOf<AlarmHandle['purgeBefore']>().toBeCallableWith(
      DateTime.makeZonedUnsafe(0, { timeZone: 'UTC' })
    );
    expectTypeOf<
      Operations.Operations<never>['purgeBefore']
    >().toBeCallableWith(DateTime.makeZonedUnsafe(0, { timeZone: 'UTC' }));
  });

  it('attaches result-preserving caller transforms with EffectRoutingClient.with', () => {
    type Client = EffectRoutingClient<{ readonly id: string }, number>;

    type With = Client['with'];

    type DurableObjectTransform = ReturnType<
      ReturnType<
        typeof defineTransform<Rpc.DurableObjectBranded & object>
      >['caller']
    >;

    type ContextTransform = ReturnType<
      ReturnType<typeof defineTransform<object, { traceId: string }>>['caller']
    >;

    type CalleeOnlyTransform = ReturnType<
      ReturnType<typeof defineTransform<object>>['callee']
    >;

    const attach = (
      client: Client,
      withTimeout: typeof timeout,
      withRetry: typeof retry,
      codec: typeof betterResultCodec,
      durableObjectOnly: DurableObjectTransform,
      withContext: ContextTransform,
      calleeOnly: CalleeOnlyTransform
    ) => {
      expectTypeOf(client.with(withTimeout, 5_000)).toEqualTypeOf<Client>();
      expectTypeOf(
        client.with(withRetry, { retries: 3 }).with(withRetry, 3)
      ).toEqualTypeOf<Client>();
      // @ts-expect-error `timeout` requires its options
      client.with(withTimeout);
      // @ts-expect-error `timeout` options are a number
      client.with(withTimeout, '5s');
      // @ts-expect-error `betterResultCodec` changes push's result type
      client.with(codec);
      // @ts-expect-error a routing session has no Durable Object `actorId`
      client.with(durableObjectOnly);
      // A routing session's `setContext` merges transform context into push's context.
      client.raw.with(withContext);
      expectTypeOf(client.with(withContext)).toEqualTypeOf<Client>();
      // @ts-expect-error a callee-only transform has no caller side
      client.with(calleeOnly);
    };

    expectTypeOf<ReturnType<With>>().toEqualTypeOf<Client>();
    expectTypeOf(attach).returns.toEqualTypeOf<void>();
  });
});

describe('Socket.make runtime', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'WebSocketRequestResponsePair',
      class {
        constructor(
          readonly request: string,
          readonly response: string
        ) {}
      }
    );
    vi.stubGlobal(
      'WebSocketPair',
      class {
        0 = new FakeWebSocket();
        1 = new FakeWebSocket();
      }
    );
    // Node's Response rejects status 101; the Workers runtime accepts it with `webSocket`.
    vi.stubGlobal(
      'Response',
      class {
        readonly status: number;
        readonly webSocket: unknown;

        constructor(
          _body: BodyInit | null,
          init: { status: number; webSocket?: unknown }
        ) {
          this.status = init.status;
          this.webSocket = init.webSocket;
        }
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('validates Effect Schema and Standard Schema inputs and serializes tagged errors by _tag', async () => {
    const context = socketContextFor(new FakeStorage());

    const socket = await Effect.runPromise(
      Socket.make(context, {
        inbound: {
          double: {
            input: Schema.FiniteFromString,
            handle: (n) => Effect.succeed(n * 2),
          },
          create: {
            input: Schema.Struct({ title: Schema.String }),
            handle: (todo) => Effect.succeed(todo.title.length),
          },
          ping: {
            input: Schema.Void,
            handle: () => Effect.succeed('pong' as const),
          },
          standard: {
            input: Schema.toStandardSchemaV1(Schema.FiniteFromString),
            handle: (n) => Effect.succeed(n + 1),
          },
          find: {
            input: Schema.String,
            handle: (id) => Effect.fail(new TodoNotFound({ id })),
          },
          spend: {
            input: Schema.Void,
            handle: () => Effect.fail(quotaExceeded),
          },
        },
        outbound: {},
      })
    );

    await Effect.runPromise(
      socket.fetch(
        new Request('https://do/ws', { headers: { Upgrade: 'websocket' } })
      )
    );

    const ws = context.sockets[context.sockets.length - 1]!;

    const call = (
      id: string,
      method: string,
      input?: string | { readonly title: string | number }
    ) =>
      Effect.runPromise(
        socket.webSocketMessage(
          ws,
          JSON.stringify({ v: 1, type: 'call', id, method, input })
        )
      );

    await call('d', 'double', '21');
    await call('c', 'create', { title: 'four' });
    await call('p', 'ping');
    await call('s', 'standard', '41');
    await call('bad-number', 'double', 'abc');
    await call('bad-struct', 'create', { title: 4 });
    await call('f', 'find', 't1');
    await call('q', 'spend');

    const frames = ws.frames();

    expect(frames.slice(0, 4)).toEqual([
      { v: 1, type: 'result', id: 'd', output: 42 },
      { v: 1, type: 'result', id: 'c', output: 4 },
      { v: 1, type: 'result', id: 'p', output: 'pong' },
      { v: 1, type: 'result', id: 's', output: 42 },
    ]);
    expect(frames.slice(4, 6)).toMatchObject([
      { type: 'error', id: 'bad-number', error: { name: 'SocketInputError' } },
      { type: 'error', id: 'bad-struct', error: { name: 'SocketInputError' } },
    ]);
    expect(frames.slice(6)).toEqual([
      {
        v: 1,
        type: 'error',
        id: 'f',
        error: { name: 'TodoNotFound', message: 'TodoNotFound' },
      },
      {
        v: 1,
        type: 'error',
        id: 'q',
        error: { name: 'QuotaExceeded', message: 'QuotaExceeded' },
      },
    ]);
  });
});

describe('executeAttempt tagged errors', () => {
  it('rejects Schema.TaggedError and Data.TaggedError failures with _tag as name and a non-empty message', async () => {
    const run = async (failure: TodoNotFound | typeof quotaExceeded) => {
      try {
        await executeAttempt(
          defaultRunner,
          Context.empty(),
          { kind: 'operation', name: 'call', id: '1', attempt: 1 },
          {},
          Effect.fail(failure)
        );
      } catch (err) {
        return err;
      }

      return undefined;
    };

    const notFound = new TodoNotFound({ id: 't1' });
    const schemaCaught = await run(notFound);

    expect(schemaCaught).toBeInstanceOf(Error);
    expect(schemaCaught).toMatchObject({
      name: 'TodoNotFound',
      message: 'TodoNotFound',
    });
    expect(Object.getOwnPropertyDescriptor(schemaCaught, 'cause')?.value).toBe(
      notFound
    );

    expect(await run(quotaExceeded)).toMatchObject({
      name: 'QuotaExceeded',
      message: 'QuotaExceeded',
    });
  });

  it('keeps retryAfterMs from tagged RetryAfterError failures', async () => {
    class SchemaRetryAfter extends Schema.TaggedError<SchemaRetryAfter>()(
      'RetryAfterError',
      { retryAfterMs: Schema.Finite }
    ) {}

    const DataRetryAfter = Data.TaggedError('RetryAfterError')<{
      readonly retryAfterMs: number;
    }>;

    const run = async (failure: SchemaRetryAfter | DataRetryAfter) => {
      try {
        await executeAttempt(
          defaultRunner,
          Context.empty(),
          { kind: 'operation', name: 'call', id: '1', attempt: 1 },
          {},
          Effect.fail(failure)
        );
      } catch (err) {
        return err;
      }

      return undefined;
    };

    type DataRetryAfter = InstanceType<typeof DataRetryAfter>;

    const failures = [
      new SchemaRetryAfter({ retryAfterMs: 250 }),
      new DataRetryAfter({ retryAfterMs: 500 }),
    ];

    const caught = await Promise.all(failures.map(run));

    for (const [index, failure] of failures.entries()) {
      expect(caught[index]).toBeInstanceOf(RetryAfterError);
      expect(caught[index]).toMatchObject({
        name: 'RetryAfterError',
        retryAfterMs: failure.retryAfterMs,
      });
      expect(
        Object.getOwnPropertyDescriptor(caught[index], 'cause')?.value
      ).toBe(failure);
    }
  });

  it('names a plain-object failure by _tag before name', async () => {
    const failure = { _tag: 'UserNotFound', name: 'Alice' };

    let caught: unknown;

    try {
      await executeAttempt(
        defaultRunner,
        Context.empty(),
        { kind: 'operation', name: 'call', id: '1', attempt: 1 },
        {},
        Effect.fail(failure)
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({ name: 'UserNotFound' });
  });
});

describe('TimestampInput with DateTime.Zoned', () => {
  it('schedules alarms and purges records with DateTime.Zoned', async () => {
    const storage = new FakeStorage();
    const at = Date.now() + 60_000;

    const purgeCutoff = DateTime.makeZonedUnsafe(Date.now(), {
      timeZone: 'Asia/Tokyo',
    });

    const purged = await Effect.runPromise(
      Effect.gen(function* () {
        const alarms = yield* Alarms.make({
          handlers: { expire: () => Effect.void },
        });

        const ops = yield* Operations.make({
          handlers: {
            charge: (call: Operations.EffectDurableCall<number>) =>
              Effect.succeed(call.payload),
          },
        });

        yield* alarms.expire(
          DateTime.makeZonedUnsafe(at, { timeZone: 'America/New_York' })
        );

        return [
          yield* alarms.purgeBefore(purgeCutoff),
          yield* ops.purgeBefore(purgeCutoff),
        ];
      }).pipe(Effect.provide(Scheduler.layer(contextFor(storage))))
    );

    expect(storage.alarmAt).toBe(at);
    expect(purged).toEqual([0, 0]);
  });
});

describe('Log', () => {
  const makeLog = (config: Log.LogConfig<string> = {}) =>
    Effect.runPromise(
      Log.make({ ...config, body: Log.body<string>() }).pipe(
        Effect.provide(Scheduler.layer(contextFor(new FakeStorage())))
      )
    );

  const append = (log: Log.EffectLog<string>, bodies: string[]) =>
    Effect.runPromise(log.append(bodies.map((body) => ({ body }))));

  it('returns Option from cursor and lease', async () => {
    const log = await makeLog({ leases: {} });

    expect(await Effect.runPromise(log.cursor('reader'))).toEqual(
      Option.none()
    );

    await Effect.runPromise(log.commit('reader', 2));

    expect(await Effect.runPromise(log.cursor('reader'))).toEqual(
      Option.some(2)
    );

    expect(await Effect.runPromise(log.lease('worker'))).toEqual(Option.none());

    await append(log, ['a']);

    const claimed = await Effect.runPromise(log.lease('worker'));

    expect(Option.getOrUndefined(claimed)).toMatchObject({
      consumer: 'worker',
      firstOffset: 0,
      lastOffset: 0,
      attempt: 1,
    });
  });

  it('streams every page from an offset and stops when the log has no lag', async () => {
    const log = await makeLog();
    const readSpy = vi.spyOn(log.raw, 'read');

    expect(
      await Effect.runPromise(Stream.runCollect(log.stream({ limit: 2 })))
    ).toEqual([]);

    await append(log, ['a', 'b', 'c', 'd', 'e']);
    readSpy.mockClear();

    const all = await Effect.runPromise(
      Stream.runCollect(log.stream({ limit: 2 }))
    );

    expect(all.map((record) => [record.offset, record.body])).toEqual([
      [0, 'a'],
      [1, 'b'],
      [2, 'c'],
      [3, 'd'],
      [4, 'e'],
    ]);
    expect(readSpy.mock.calls.map(([options]) => options)).toEqual([
      { from: 0, limit: 2 },
      { from: 2, limit: 2 },
      { from: 4, limit: 2 },
    ]);

    const tail = await Effect.runPromise(
      Stream.runCollect(log.stream({ from: 3 }))
    );

    expect(tail.map((record) => record.body)).toEqual(['d', 'e']);
  });

  it('fails the stream with a LogTruncated reason below the retained window', async () => {
    const log = await makeLog({ retention: { maxRecords: 2 } });

    await append(log, ['a', 'b', 'c', 'd', 'e']);
    await Effect.runPromise(log.trim);

    const oldest = await Effect.runPromise(
      log.stream({ from: 0 }).pipe(
        Stream.runCollect,
        Effect.as(-1),
        Effect.catchReason('DurabilityError', 'LogTruncated', (reason) =>
          Effect.succeed(reason.oldestOffset)
        )
      )
    );

    expect(oldest).toBe(3);
  });

  it('starts an unbounded stream at the oldest readable offset of a trimmed log', async () => {
    const log = await makeLog({ retention: { maxRecords: 2 } });

    await append(log, ['a', 'b', 'c', 'd', 'e']);
    await Effect.runPromise(log.trim);

    const records = await Effect.runPromise(Stream.runCollect(log.stream()));

    expect(records.map((record) => [record.offset, record.body])).toEqual([
      [3, 'd'],
      [4, 'e'],
    ]);

    const explicit = await Effect.runPromiseExit(
      Stream.runCollect(log.stream({ from: 0 }))
    );

    expect(failureOf(explicit)).toMatchObject({
      method: 'log.read',
      reason: { _tag: 'LogTruncated', requestedOffset: 0, oldestOffset: 3 },
    });
  });

  describe('withLease', () => {
    it('returns None without running use when no range is available', async () => {
      const log = await makeLog({ leases: {} });
      const use = vi.fn(() => Effect.succeed('ran'));

      expect(await Effect.runPromise(log.withLease('worker', use))).toEqual(
        Option.none()
      );
      expect(use).not.toHaveBeenCalled();
    });

    it('acks the lease after use succeeds and passes limit and maxBytes', async () => {
      const log = await makeLog({ leases: {} });
      const leaseSpy = vi.spyOn(log.raw, 'lease');

      await append(log, ['a', 'b', 'c']);

      const result = await Effect.runPromise(
        log.withLease(
          'worker',
          (lease) => Effect.succeed(lease.records.map((record) => record.body)),
          { limit: 2, maxBytes: 1_000 }
        )
      );

      expect(result).toEqual(Option.some(['a', 'b']));
      expect(leaseSpy).toHaveBeenCalledWith('worker', 2, { maxBytes: 1_000 });

      const next = await Effect.runPromise(log.lease('worker'));

      expect(Option.getOrUndefined(next)).toMatchObject({
        firstOffset: 2,
        attempt: 1,
      });
    });

    it('nacks and keeps the original failure or defect when use fails', async () => {
      const log = await makeLog({ leases: {} });
      const nackSpy = vi.spyOn(log.raw, 'nack');

      await append(log, ['a']);

      const transient = new TransientError({ detail: 'retry me' });

      const failed = await Effect.runPromiseExit(
        log.withLease('worker', () => Effect.fail(transient))
      );

      expect(failureOf(failed)).toBe(transient);
      expect(nackSpy).toHaveBeenCalledTimes(1);

      const defect = new Error('boom');

      const died = await Effect.runPromiseExit(
        log.withLease('worker', () => Effect.die(defect))
      );

      expect(Exit.isFailure(died) ? Cause.squash(died.cause) : undefined).toBe(
        defect
      );
      expect(nackSpy).toHaveBeenCalledTimes(2);

      const redelivered = await Effect.runPromise(log.lease('worker'));

      expect(Option.getOrUndefined(redelivered)).toMatchObject({
        firstOffset: 0,
        attempt: 3,
      });
    });

    it('nacks and stays interrupted when use is interrupted', async () => {
      const log = await makeLog({ leases: {} });
      const nackSpy = vi.spyOn(log.raw, 'nack');
      const started = Deferred.makeUnsafe<void>();

      await append(log, ['a']);

      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            log.withLease('worker', () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never)
              )
            )
          );

          yield* Deferred.await(started);
          yield* Fiber.interrupt(fiber);

          return yield* Fiber.await(fiber);
        })
      );

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true
      );
      expect(nackSpy).toHaveBeenCalledTimes(1);

      const redelivered = await Effect.runPromise(log.lease('worker'));

      expect(Option.getOrUndefined(redelivered)).toMatchObject({
        firstOffset: 0,
        attempt: 2,
      });
    });

    it('nacks and keeps the defect when use throws synchronously', async () => {
      const log = await makeLog({ leases: {} });
      const nackSpy = vi.spyOn(log.raw, 'nack');

      await append(log, ['a']);

      const defect = new Error('sync boom');

      const exit = await Effect.runPromiseExit(
        log.withLease('worker', () => {
          throw defect;
        })
      );

      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBe(
        defect
      );
      expect(nackSpy).toHaveBeenCalledTimes(1);

      const redelivered = await Effect.runPromise(log.lease('worker'));

      expect(Option.getOrUndefined(redelivered)).toMatchObject({
        firstOffset: 0,
        attempt: 2,
      });
    });

    it('nacks a lease claimed while the fiber was being interrupted', async () => {
      const log = await makeLog({ leases: {} });
      const nackSpy = vi.spyOn(log.raw, 'nack');
      const rawLease = log.raw.lease.bind(log.raw);
      const leaseStarted = Deferred.makeUnsafe<void>();
      const releaseLease = Deferred.makeUnsafe<void>();

      vi.spyOn(log.raw, 'lease').mockImplementationOnce(
        async (...args: Parameters<typeof log.raw.lease>) => {
          Effect.runSync(Deferred.succeed(leaseStarted, undefined));
          await Effect.runPromise(Deferred.await(releaseLease));

          return rawLease(...args);
        }
      );

      await append(log, ['a']);

      const use = vi.fn(() => Effect.succeed('ran'));

      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(log.withLease('worker', use));

          yield* Deferred.await(leaseStarted);

          const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));

          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseLease, undefined);
          yield* Fiber.join(interrupting);

          return yield* Fiber.await(fiber);
        })
      );

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true
      );
      expect(use).not.toHaveBeenCalled();
      expect(nackSpy).toHaveBeenCalledTimes(1);

      const redelivered = await Effect.runPromise(log.lease('worker'));

      expect(Option.getOrUndefined(redelivered)).toMatchObject({
        firstOffset: 0,
        attempt: 2,
      });
    });

    it('fails with a LogLease reason and does not nack when ack fails', async () => {
      const log = await makeLog({ leases: {} });
      const nackSpy = vi.spyOn(log.raw, 'nack');

      await append(log, ['a']);

      const exit = await Effect.runPromiseExit(
        log.withLease('worker', (lease) =>
          log.ack('worker', lease.batchId).pipe(Effect.as('done'))
        )
      );

      const err = failureOf(exit);

      expect(err).toBeInstanceOf(DurabilityError);
      expect(err).toMatchObject({
        method: 'log.ack',
        reason: { _tag: 'LogLease' },
      });
      expect(nackSpy).not.toHaveBeenCalled();
    });
  });
});
