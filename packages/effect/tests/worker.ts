import { DurableObject } from 'cloudflare:workers';
import { RetryAfterError, type DurableOperationResult } from 'durability';
import {
  Context,
  DateTime,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Schema,
} from 'effect';
import {
  Alarms,
  AttemptRunner,
  Operations,
  Scheduler,
  Socket,
  event,
  type AttemptInfo,
  type AttemptRunnerService,
} from '../src/index.js';

class FlakyError extends Schema.TaggedError<FlakyError>()('FlakyError', {
  attempt: Schema.Finite,
}) {
  override get message(): string {
    return `flaky on attempt ${this.attempt}`;
  }
}

class FatalError extends Schema.TaggedError<FatalError>()('FatalError', {
  attempt: Schema.Finite,
}) {
  override get message(): string {
    return `fatal on attempt ${this.attempt}`;
  }

  get isRetryable(): boolean {
    return false;
  }
}

class TodoNotFound extends Schema.TaggedError<TodoNotFound>(
  '@app/TodoNotFound'
)('TodoNotFound', { id: Schema.String }) {
  override get message(): string {
    return `Todo ${this.id} not found`;
  }
}

class StorageLog extends Context.Service<
  StorageLog,
  {
    readonly record: (entry: string) => Effect.Effect<void>;
    readonly read: Effect.Effect<readonly string[]>;
  }
>()('@durability/effect/tests/worker/StorageLog') {
  static readonly layer = (ctx: DurableObjectState) =>
    Layer.succeed(
      StorageLog,
      StorageLog.of({
        record: (entry) =>
          Effect.sync(() => {
            const current = ctx.storage.kv.get<string[]>('runs') ?? [];
            ctx.storage.kv.put('runs', [...current, entry]);
          }),
        read: Effect.sync(() => ctx.storage.kv.get<string[]>('runs') ?? []),
      })
    );
}

class InvocationTag extends Context.Service<InvocationTag, string>()(
  '@durability/effect/tests/worker/InvocationTag'
) {}

class LocalMemoTag extends Context.Service<LocalMemoTag, string>()(
  '@durability/effect/tests/worker/LocalMemoTag'
) {}

const record = (entry: string) => StorageLog.use((log) => log.record(entry));

const makeEffectOperations = () =>
  Operations.make({
    retries: { maxAttempts: 3, delay: () => 10 },
    methods: {
      hang: { attemptTimeoutMs: 120, retries: { maxAttempts: 1 } },
      retryFloor: { retries: { maxAttempts: 2, delay: () => 1 } },
      memoFlow: { retries: { maxAttempts: 3, delay: () => 10 } },
    },
    handlers: {
      double: (
        call: Operations.EffectDurableCall<{ readonly value: number }>
      ) =>
        Effect.gen(function* () {
          const tag = yield* InvocationTag;
          yield* record(`double:${call.id}:${tag}`);

          return call.payload.value * 2;
        }),
      flaky: (
        call: Operations.EffectDurableCall<{ readonly succeedOn: number }>
      ) =>
        Effect.gen(function* () {
          yield* record(`flaky:${call.attempt}`);

          if (call.attempt < call.payload.succeedOn) {
            return yield* new FlakyError({ attempt: call.attempt });
          }

          return `ok:${call.attempt}`;
        }),
      fatal: (call: Operations.EffectDurableCall<Record<string, never>>) =>
        Effect.gen(function* () {
          yield* record(`fatal:${call.attempt}`);

          return yield* new FatalError({ attempt: call.attempt });
        }),
      retryFloor: (
        call: Operations.EffectDurableCall<{ readonly floorMs: number }>
      ) =>
        Effect.gen(function* () {
          yield* record(`retryFloor:${call.attempt}:${Date.now()}`);

          if (call.attempt === 1) {
            return yield* Effect.fail(
              new RetryAfterError('slow down', call.payload.floorMs)
            );
          }

          return 'passed';
        }),
      hang: () =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(record('hang:acquired'), () =>
            record('hang:released')
          );

          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => record('hang:interrupted'))
          );
        }),
      memoFlow: (
        call: Operations.EffectDurableCall<{ readonly key: string }>
      ) =>
        Effect.gen(function* () {
          const computed = yield* call.memoize(
            'cached',
            Effect.gen(function* () {
              const local = yield* LocalMemoTag;
              yield* record(`memo:compute:${call.attempt}:${local}`);

              return `v:${local}`;
            })
          );

          const failedOnce = yield* call
            .memoize(
              'flaky-memo',
              Effect.gen(function* () {
                yield* record(`memo:flaky:${call.attempt}`);

                if (call.attempt === 1) {
                  return yield* new FlakyError({ attempt: call.attempt });
                }

                return 'recovered';
              })
            )
            .pipe(Effect.tapError((err) => record(`memo:caught:${err.name}`)));

          return `${computed}:${failedOnce}`;
        }).pipe(Effect.provideService(LocalMemoTag, 'ctx-ok')),
      checkSpan: () =>
        Effect.gen(function* () {
          const span = yield* Effect.currentParentSpan.pipe(Effect.option);

          if (Option.isNone(span) || !('parent' in span.value)) {
            return { name: 'none', hasParent: false };
          }

          return {
            name: span.value.name,
            hasParent: Option.isSome(span.value.parent),
          };
        }),
    },
    onLifecycleEvent: (lifecycleEvent) =>
      record(`lifecycle:op:${lifecycleEvent.type}`),
  });

type TestOperations = Effect.Success<ReturnType<typeof makeEffectOperations>>;

const makeEffectAlarms = (getLevel: () => 'active' | 'idle') =>
  Alarms.make({
    retries: { maxAttempts: 3, delay: () => 10 },
    methods: {
      hang: { attemptTimeoutMs: 120, retries: { maxAttempts: 1 } },
    },
    activity: getLevel,
    handlers: {
      record: (info) =>
        Effect.gen(function* () {
          const tag = yield* InvocationTag;
          yield* record(`alarm:record:${info.attempt}:${tag}`);
        }),
      fatal: (info) =>
        record(`alarm:fatal:${info.attempt}`).pipe(
          Effect.andThen(Effect.fail(new FatalError({ attempt: info.attempt })))
        ),
      hang: () =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(record('alarm:hang:acquired'), () =>
            record('alarm:hang:released')
          );

          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => record('alarm:hang:interrupted'))
          );
        }),
      slow: () =>
        record('alarm:slow:start').pipe(
          Effect.andThen(Effect.sleep('5 seconds')),
          Effect.andThen(record('alarm:slow:end'))
        ),
      heartbeat: Alarms.every({ active: '50 millis', idle: '1 hour' }, (info) =>
        record(`alarm:heartbeat:${info.level}`)
      ),
    },
    onLifecycleEvent: (lifecycleEvent) =>
      record(`lifecycle:alarm:${lifecycleEvent.type}`),
  });

type TestAlarms = Effect.Success<ReturnType<typeof makeEffectAlarms>>;

interface DurabilityBundle {
  readonly scheduler: Scheduler.SchedulerService;
  readonly operations: TestOperations;
  readonly alarms: TestAlarms;
}

class DurabilityBundleService extends Context.Service<
  DurabilityBundleService,
  DurabilityBundle
>()('@durability/effect/tests/worker/DurabilityBundleService') {}

export class EffectDurabilityTestObject extends DurableObject {
  #level: 'active' | 'idle' = 'idle';
  readonly #attemptInfos: AttemptInfo[] = [];
  readonly #runtime: ManagedRuntime.ManagedRuntime<
    DurabilityBundleService | StorageLog,
    never
  >;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    const customRunner: AttemptRunnerService = {
      run: (info, effect, context, options) => {
        this.#attemptInfos.push(info);

        const withInvocation = Context.add(
          context,
          InvocationTag,
          `${info.kind}:${info.name}`
        );

        return Effect.runPromiseExitWith(withInvocation)(effect, options);
      },
    };

    const baseLayer = Layer.mergeAll(
      StorageLog.layer(ctx),
      Layer.succeed(AttemptRunner, customRunner),
      Layer.succeed(InvocationTag, 'direct')
    );

    const schedulerLayer = Scheduler.layer(ctx).pipe(Layer.provide(baseLayer));

    const bundleLayer = Layer.effect(
      DurabilityBundleService,
      Effect.withSpan('do.construction')(
        Effect.gen({ self: this }, function* () {
          const scheduler = yield* Scheduler.Scheduler;
          const operations = yield* makeEffectOperations();
          const alarms = yield* makeEffectAlarms(() => this.#level);

          return DurabilityBundleService.of({ scheduler, operations, alarms });
        })
      )
    ).pipe(Layer.provide(Layer.mergeAll(baseLayer, schedulerLayer)));

    this.#runtime = ManagedRuntime.make(Layer.mergeAll(baseLayer, bundleLayer));
  }

  override alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) => bundle.scheduler.alarm(info))
    );
  }

  double(id: string, value: number): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.double({ id, payload: { value } })
      )
    );
  }

  doubleResult(id: string): Promise<DurableOperationResult<number>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.double.getResult(id)
      )
    );
  }

  flaky(id: string, succeedOn: number): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.flaky({ id, payload: { succeedOn } })
      )
    );
  }

  flakyResult(id: string): Promise<DurableOperationResult<string>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.flaky.getResult(id)
      )
    );
  }

  fatal(id: string): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.fatal({ id, payload: {} })
      )
    );
  }

  fatalResult(id: string): Promise<DurableOperationResult<never>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.fatal.getResult(id)
      )
    );
  }

  retryFloor(id: string, floorMs: number): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.retryFloor({ id, payload: { floorMs } })
      )
    );
  }

  retryFloorResult(id: string): Promise<DurableOperationResult<string>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.retryFloor.getResult(id)
      )
    );
  }

  hangOp(id: string): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.hang({ id, payload: undefined })
      )
    );
  }

  hangOpResult(id: string): Promise<DurableOperationResult<never>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.hang.getResult(id)
      )
    );
  }

  memoFlow(id: string, key: string): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.memoFlow({ id, payload: { key } })
      )
    );
  }

  memoFlowResult(id: string): Promise<DurableOperationResult<string>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.memoFlow.getResult(id)
      )
    );
  }

  checkSpan(id: string): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.checkSpan({ id, payload: undefined })
      )
    );
  }

  checkSpanResult(
    id: string
  ): Promise<DurableOperationResult<{ name: string; hasParent: boolean }>> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.checkSpan.getResult(id)
      )
    );
  }

  duplicateReasons(id: string): Promise<{
    readonly call: string;
    readonly payload: string;
    readonly isRetryable: boolean;
  }> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        Effect.gen(function* () {
          yield* bundle.operations.double({ id, payload: { value: 1 } });

          const call = yield* bundle.operations
            .flaky({ id, payload: { succeedOn: 1 } })
            .pipe(
              Effect.as('accepted'),
              Effect.catchReason('DurabilityError', 'DuplicateCall', (reason) =>
                Effect.succeed(reason.detail)
              )
            );

          const payload = yield* bundle.operations
            .double({ id, payload: { value: 2 } })
            .pipe(
              Effect.as({ detail: 'accepted', isRetryable: true }),
              Effect.catchReason(
                'DurabilityError',
                'DuplicatePayload',
                (reason) =>
                  Effect.succeed({
                    detail: reason.detail,
                    isRetryable: reason.isRetryable,
                  })
              )
            );

          return {
            call,
            payload: payload.detail,
            isRetryable: payload.isRetryable,
          };
        })
      )
    );
  }

  purgeOpsBefore(epochMs: number): Promise<number> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.operations.purgeBefore(DateTime.makeUnsafe(epochMs))
      )
    );
  }

  scheduleAlarm(
    name: 'record' | 'fatal' | 'hang' | 'slow' | 'heartbeat',
    atMs: number
  ): Promise<void> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.alarms[name](DateTime.makeUnsafe(atMs))
      )
    );
  }

  cancelSlowAlarm(): Promise<boolean> {
    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) => bundle.alarms.slow.cancel)
    );
  }

  activateHeartbeat(): Promise<void> {
    this.#level = 'active';

    return this.#runtime.runPromise(
      DurabilityBundleService.use((bundle) =>
        bundle.alarms.raiseActivity('active')
      )
    );
  }

  runs(): Promise<readonly string[]> {
    return this.#runtime.runPromise(StorageLog.use((log) => log.read));
  }

  attemptInfos(): AttemptInfo[] {
    return [...this.#attemptInfos];
  }
}

class PrefixService extends Context.Service<
  PrefixService,
  { readonly prefix: string }
>()('@durability/effect/tests/worker/PrefixService') {}

const makeTestSocket = (ctx: DurableObjectState) =>
  Socket.make(ctx, {
    retention: 10,
    metadata: (request) =>
      Effect.succeed(request.headers.get('x-user') ?? 'anonymous'),
    inbound: {
      echo: {
        input: Schema.Struct({ text: Schema.String }),
        handle: (input, call: Socket.SocketCall<string>) =>
          PrefixService.use(({ prefix }) =>
            Effect.succeed(`${prefix}:${call.metadata}:${input.text}`)
          ),
      },
      doubleFromString: {
        input: Schema.FiniteFromString,
        handle: (value) => Effect.succeed(value * 2),
      },
      findTodo: {
        input: Schema.Struct({ id: Schema.String }),
        handle: ({ id }) =>
          id === 'known'
            ? Effect.succeed({ id, title: 'Write tests' })
            : Effect.fail(new TodoNotFound({ id })),
      },
      usesThis: {
        input: Schema.toStandardSchemaV1(Schema.Undefined),
        handle() {
          return Effect.succeed(this.input !== undefined);
        },
      },
    },
    outbound: {
      note: event<{ readonly text: string }>(),
    },
  });

export type TestEffectSocket = Effect.Success<
  ReturnType<typeof makeTestSocket>
>;

class SocketService extends Context.Service<SocketService, TestEffectSocket>()(
  '@durability/effect/tests/worker/SocketService'
) {}

export class EffectSocketTestObject extends DurableObject {
  declare readonly socket: TestEffectSocket;
  readonly #runtime: ManagedRuntime.ManagedRuntime<SocketService, never>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);

    const prefixLayer = Layer.succeed(
      PrefixService,
      PrefixService.of({ prefix: 'srv' })
    );

    const socketLayer = Layer.effect(SocketService, makeTestSocket(ctx)).pipe(
      Layer.provide(prefixLayer)
    );

    this.#runtime = ManagedRuntime.make(socketLayer);
  }

  override fetch(request: Request): Promise<Response> {
    return this.#runtime.runPromise(
      SocketService.use((socket) => socket.fetch(request))
    );
  }

  override webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): Promise<void> {
    return this.#runtime.runPromise(
      SocketService.use((socket) => socket.webSocketMessage(ws, message))
    );
  }

  override webSocketClose(ws: WebSocket): void {
    void this.#runtime.runPromise(
      SocketService.use((socket) => socket.webSocketClose(ws))
    );
  }

  emitNote(text: string): Promise<void> {
    return this.#runtime.runPromise(
      SocketService.use((socket) => socket.note({ text }))
    );
  }
}

export default {
  fetch(request: Request, env: Cloudflare.Env): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') ?? 'default';

    const stub = env.EFFECT_SOCKET_TEST.get(
      env.EFFECT_SOCKET_TEST.idFromName(id)
    );

    return stub.fetch(request);
  },
};

export {
  EffectPrimitivesTestObject,
  EffectSemaphoreHolderObject,
} from './primitives-worker.js';

declare global {
  namespace Cloudflare {
    interface Env {
      EFFECT_TEST: DurableObjectNamespace<EffectDurabilityTestObject>;
      EFFECT_SOCKET_TEST: DurableObjectNamespace<EffectSocketTestObject>;
      EFFECT_PRIMITIVES_TEST: DurableObjectNamespace<
        import('./primitives-worker.js').EffectPrimitivesTestObject
      >;
      EFFECT_SEMAPHORE_HOLDER: DurableObjectNamespace<
        import('./primitives-worker.js').EffectSemaphoreHolderObject
      >;
    }
  }
}
