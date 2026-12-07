import type {
  AnyDurabilitySocket,
  DurabilitySocketClient,
  SocketConnection,
} from 'durability/client';
import {
  DurableAlarmTimeoutError,
  DurableAttemptTimeoutError,
  DurableMemoLimitError,
  DurableMemoSerializationError,
  NonRetryableError,
  RetryAfterError,
  type DurabilityContext,
  type DurableMemoize,
} from 'durability';
import {
  Cause,
  Context,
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
  Tracer,
} from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  Alarms,
  AttemptRunner,
  DurabilityError,
  Operations,
  Scheduler,
  Socket,
  event,
  type AttemptInfo,
  type AttemptRunnerService,
} from './index.js';
import {
  assertAllowedNames,
  executeAttempt,
  stripTransientContext,
  toEpochMillis,
  toPeriodMillis,
} from './internal/bridge.js';
import { wrapMemoize } from './Memoize.js';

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

describe('DurabilityError', () => {
  it('marks NonRetryableError and isRetryable=false causes as non-retryable', () => {
    const transient = new DurabilityError({
      method: 'operations.run',
      cause: new Error('network blip'),
    });

    const nonRetryable = new DurabilityError({
      method: 'memoize',
      cause: new DurableMemoLimitError('too large'),
    });

    const serialization = new DurabilityError({
      method: 'memoize',
      cause: new DurableMemoSerializationError('k'),
    });

    const fatal = new DurabilityError({
      method: 'operations.run',
      cause: new FatalError({ detail: 'bad payload' }),
    });

    expect(transient.isRetryable).toBe(true);
    expect(transient.message).toContain('operations.run');
    expect(transient.message).toContain('network blip');
    expect(nonRetryable.isRetryable).toBe(false);
    expect(serialization.isRetryable).toBe(false);
    expect(fatal.isRetryable).toBe(false);

    const nullProto: object = Object.create(null, {
      _tag: { value: 'NullProtoError', enumerable: true },
    });

    const nullProtoErr = new DurabilityError({
      method: 'operations.run',
      cause: nullProto,
    });

    expect(nullProtoErr.message).toBe(
      'Durability operations.run failed: Unknown thrown value'
    );
  });
});

describe('time and period conversion', () => {
  it('converts epoch millis, Date, and DateTime.Utc', () => {
    const ms = 1_750_000_000_000;

    expect(toEpochMillis(ms)).toBe(ms);
    expect(toEpochMillis(new Date(ms))).toBe(ms);
    expect(toEpochMillis(DateTime.makeUnsafe(ms))).toBe(ms);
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
