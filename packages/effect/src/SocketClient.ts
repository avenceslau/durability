import type {
  AnyDurabilitySocket,
  InboundOf,
  OutboundOf,
  SocketInboundInput,
  SocketInboundOutput,
  SocketMessageMaps,
  SocketOutboundPayload,
  SocketStatus,
} from 'durability/client';
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  Match,
  Option,
  Predicate,
  Pull,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
} from 'effect';
import type { Cause } from 'effect';

export type {
  AnyDurabilitySocket,
  InboundOf,
  OutboundOf,
  SocketInboundInput,
  SocketInboundOutput,
  SocketMessageMaps,
  SocketOutboundPayload,
  SocketStatus,
};

const socketProtocolVersion = 1;

/** Largest text frame either side accepts, in UTF-16 code units. */
const socketMaxFrameLength = 1024 * 1024;

/** Close code a server sends when the client violates the wire protocol. */
const socketProtocolErrorCode = 4002;

const pingText = '{"v":1,"type":"ping"}';
const pongText = '{"v":1,"type":"pong"}';

/** The connection was closed while a call was waiting. */
export class SocketClosedReason extends Schema.TaggedError<SocketClosedReason>(
  '@durability/effect/SocketClient/SocketClosedReason'
)('Closed', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** The connection dropped while a call was in flight; it is not replayed. */
export class SocketConnectionLostReason extends Schema.TaggedError<SocketConnectionLostReason>(
  '@durability/effect/SocketClient/SocketConnectionLostReason'
)('ConnectionLost', {
  method: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A call did not receive a reply within `timeout`. */
export class SocketTimeoutReason extends Schema.TaggedError<SocketTimeoutReason>(
  '@durability/effect/SocketClient/SocketTimeoutReason'
)('Timeout', {
  method: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A frame could not be encoded, or the server sent one the client cannot interpret. */
export class SocketProtocolReason extends Schema.TaggedError<SocketProtocolReason>(
  '@durability/effect/SocketClient/SocketProtocolReason'
)('Protocol', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A server-side inbound handler failed; `remoteName` and `detail` are the server's. */
export class SocketRemoteReason extends Schema.TaggedError<SocketRemoteReason>(
  '@durability/effect/SocketClient/SocketRemoteReason'
)('Remote', {
  remoteName: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** The WebSocket implementation threw while opening a connection. */
export class SocketUnknownReason extends Schema.TaggedError<SocketUnknownReason>(
  '@durability/effect/SocketClient/SocketUnknownReason'
)('Unknown', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const SocketClientErrorReason = Schema.Union([
  SocketClosedReason,
  SocketConnectionLostReason,
  SocketTimeoutReason,
  SocketProtocolReason,
  SocketRemoteReason,
  SocketUnknownReason,
]);

export type SocketClientErrorReason = typeof SocketClientErrorReason.Type;

/**
 * A WebSocket RPC call failed. Narrow by reason with
 * `Effect.catchReason('SocketClientError', 'Timeout', ...)`.
 */
export class SocketClientError extends Schema.TaggedError<SocketClientError>(
  '@durability/effect/SocketClient/SocketClientError'
)('SocketClientError', {
  method: Schema.String,
  reason: SocketClientErrorReason,
}) {
  override get message(): string {
    return this.reason.message;
  }
}

/** The part of a `WebSocket` the client uses. */
export type SocketClientWebSocket = Pick<
  WebSocket,
  'addEventListener' | 'close' | 'send'
>;

export interface SocketClientConfig {
  /** Builds the WebSocket URL for one Durable Object. */
  readonly url: (id: string) => string;
  /** Fails unanswered calls after this long. Defaults to 2 minutes. */
  readonly timeout?: Duration.Input | undefined;
  /** Interval between keep-alive pings; a silent connection is dropped after two. Defaults to 30 seconds. */
  readonly pingInterval?: Duration.Input | undefined;
  /**
   * Delays between reconnect attempts, restarted after every successful open.
   * When the schedule ends, the connection closes. Defaults to
   * {@link defaultReconnectSchedule}.
   */
  readonly reconnectSchedule?:
    | Schedule.Schedule<unknown, unknown, never, never>
    | undefined;
  /** WebSocket implementation. Defaults to the global `WebSocket`. */
  readonly webSocket?: (new (url: string) => SocketClientWebSocket) | undefined;
}

/** Exponential backoff from 250 ms, capped at one minute, with jitter. */
export const defaultReconnectSchedule = Schedule.exponential('250 millis').pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1)))
  ),
  Schedule.jittered
);

/** Raw WebSocket message payload delivered by a `message` event. */
type SocketMessageData = MessageEvent['data'];

/** One `rpc` call as seen by a {@link SocketMiddleware}. */
export interface SocketMiddlewareCall<E = SocketClientError, R = never> {
  readonly method: string;
  readonly input: unknown;
  /** Runs the rest of the pipeline, with `input` replaced when an argument is passed. */
  readonly next: <Input = undefined>(
    input?: Input
  ) => Effect.Effect<unknown, E, R>;
}

/** Wraps every `rpc` call; added with `client.with(middleware)`, outermost last. */
export type SocketMiddleware<EIn, RIn, EOut, ROut> = (
  call: SocketMiddlewareCall<EIn, RIn>
) => Effect.Effect<unknown, EOut, ROut>;

/** One call recorded by {@link logging}. */
export type SocketCallLog<E = SocketClientError> =
  | {
      readonly ok: true;
      readonly method: string;
      readonly input: unknown;
      readonly output: unknown;
      readonly durationMs: number;
    }
  | {
      readonly ok: false;
      readonly method: string;
      readonly input: unknown;
      readonly error: E;
      readonly durationMs: number;
    };

const logCall = (entry: SocketCallLog<unknown>): Effect.Effect<void> =>
  entry.ok
    ? Effect.logDebug('Socket call succeeded', entry)
    : Effect.logError('Socket call failed', entry);

/**
 * Middleware that records every call's input, output or error, and duration.
 * Logs successes at Debug and failures at Error unless `log` is given.
 */
export function logging(
  log?: undefined
): <E, R>(call: SocketMiddlewareCall<E, R>) => Effect.Effect<unknown, E, R>;
export function logging<E = SocketClientError, LE = never, LR = never>(
  log: ((entry: SocketCallLog<E>) => Effect.Effect<void, LE, LR>) | undefined
): <R>(
  call: SocketMiddlewareCall<E, R>
) => Effect.Effect<unknown, E | LE, R | LR>;
export function logging<E = SocketClientError, LE = never, LR = never>(
  log: (entry: SocketCallLog<E>) => Effect.Effect<void, LE, LR> = logCall
) {
  return <R>(
    call: SocketMiddlewareCall<E, R>
  ): Effect.Effect<unknown, E | LE, R | LR> =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
      const elapsed = Effect.map(
        Clock.currentTimeMillis,
        (now) => now - startedAt
      );

      return call.next().pipe(
        Effect.tapError((error) =>
          Effect.flatMap(elapsed, (durationMs) =>
            log({
              ok: false,
              method: call.method,
              input: call.input,
              error,
              durationMs,
            })
          )
        ),
        Effect.tap((output) =>
          Effect.flatMap(elapsed, (durationMs) =>
            log({
              ok: true,
              method: call.method,
              input: call.input,
              output,
              durationMs,
            })
          )
        )
      );
    });
}

type EffectRpcMethod<Input, Output, E, R> = [Input] extends [void]
  ? () => Effect.Effect<Output, E, R>
  : (input: Input) => Effect.Effect<Output, E, R>;

/** Typed RPC surface derived from a server socket's inbound handlers. */
export type EffectRpcMethods<Inbound, E = SocketClientError, R = never> = {
  readonly [Method in Exclude<keyof Inbound, symbol | 'then'>]: EffectRpcMethod<
    SocketInboundInput<Inbound[Method]>,
    SocketInboundOutput<Inbound[Method]>,
    E,
    R
  >;
};

/** Item yielded by `EffectSocketConnection.events(...)`, in wire order. */
export type SocketClientEvent<
  Outbound,
  Name extends Exclude<keyof Outbound, symbol>,
> =
  | {
      [K in Name]: {
        readonly _tag: 'Event';
        readonly name: K;
        readonly payload: SocketOutboundPayload<Outbound[K]>;
      };
    }[Name]
  | {
      readonly _tag: 'Resync';
      readonly names: ReadonlyArray<`${Name}`>;
    };

type OutboundName<Socket extends AnyDurabilitySocket> = Exclude<
  keyof OutboundOf<Socket>,
  symbol
>;

/** One WebSocket connection to one Durable Object. */
export interface EffectSocketConnection<
  Socket extends AnyDurabilitySocket,
  E = SocketClientError,
  R = never,
> {
  /**
   * Typed RPC methods. Interrupting a call that has not been sent yet keeps it
   * off the wire; interrupting a sent call stops waiting for its reply, but the
   * server may still run it.
   */
  readonly rpc: EffectRpcMethods<InboundOf<Socket>, E, R>;
  readonly status: Effect.Effect<SocketStatus>;
  /** Emits the current status, then every change; ends on `'closed'`. */
  readonly statusChanges: Stream.Stream<SocketStatus>;
  /**
   * Subscribes to outbound events. `'Resync'` marks names whose history is not
   * continuous (first subscription, or a reconnect the server could not
   * replay); rebuild their state from a snapshot. Ends when the connection
   * closes.
   */
  readonly events: <
    const Names extends readonly [
      OutboundName<Socket>,
      ...OutboundName<Socket>[],
    ],
  >(
    ...names: Names
  ) => Stream.Stream<SocketClientEvent<OutboundOf<Socket>, Names[number]>>;
  /** Permanently closes the connection and fails outstanding calls. */
  readonly close: Effect.Effect<void>;
}

/** Effect WebSocket client for a `DurabilitySocket` or `EffectSocket`. */
export interface EffectSocketClient<
  Socket extends AnyDurabilitySocket,
  E = SocketClientError,
  R = never,
> {
  /** Returns a client whose `rpc` calls also run through `middleware`. */
  readonly with: <E2, R2>(
    middleware: SocketMiddleware<E, R, E2, R2>
  ) => EffectSocketClient<Socket, E2, R2>;
  /**
   * Opens a connection to the Durable Object identified by `id`. The WebSocket
   * opens on the first call or subscription and closes with the `Scope`.
   */
  readonly connect: (
    id: string
  ) => Effect.Effect<EffectSocketConnection<Socket, E, R>, never, Scope.Scope>;
}

type Settings = {
  readonly url: (id: string) => string;
  readonly timeout: Duration.Duration;
  readonly pingInterval: Duration.Duration;
  readonly reconnectSchedule: Schedule.Schedule<unknown, unknown, never, never>;
  readonly webSocket: new (url: string) => SocketClientWebSocket;
};

type Invoke<E, R> = <Input>(
  method: string,
  input: Input
) => Effect.Effect<unknown, E, R>;

type WireEvent =
  | {
      readonly _tag: 'Event';
      readonly name: EventName;
      readonly payload: unknown;
    }
  | { readonly _tag: 'Resync'; readonly names: ReadonlyArray<string> };

type EventName = string | number;

type EventSink = {
  /** Wire name to the key passed to `events(...)`. */
  readonly names: ReadonlyMap<string, EventName>;
  /** Names that still owe this stream its first `'Resync'`. */
  readonly pendingInitial: Set<string>;
  readonly queue: Queue.Queue<WireEvent, Cause.Done>;
};

type PendingCall = {
  readonly method: string;
  readonly text: string;
  sent: boolean;
  readonly deferred: Deferred.Deferred<unknown, SocketClientError>;
};

type ControlCommand =
  | { readonly _tag: 'StartPing'; readonly generation: number }
  | { readonly _tag: 'ScheduleReconnect'; readonly generation: number }
  | {
      readonly _tag: 'LogWarning';
      readonly message: string;
      readonly cause: unknown;
    }
  | { readonly _tag: 'LogError'; readonly message: string };

type OpenConnection = {
  readonly send: Invoke<SocketClientError, never>;
  readonly status: Effect.Effect<SocketStatus>;
  readonly statusChanges: Stream.Stream<SocketStatus>;
  readonly events: (
    names: ReadonlyArray<EventName>
  ) => Stream.Stream<WireEvent>;
  readonly close: Effect.Effect<void>;
};

const RemoteError = Schema.Struct({
  name: Schema.String,
  message: Schema.String,
});

const Version = Schema.Literal(socketProtocolVersion);

const ServerFrame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      v: Version,
      type: Schema.Literal('result'),
      id: Schema.String,
      output: Schema.optionalKey(Schema.Unknown),
    }),
    Schema.Struct({
      v: Version,
      type: Schema.Literal('error'),
      id: Schema.String,
      error: RemoteError,
    }),
    Schema.Struct({
      v: Version,
      type: Schema.Literal('subscribed'),
      id: Schema.String,
      seq: Schema.Int,
      replayed: Schema.Boolean,
    }),
    Schema.Struct({
      v: Version,
      type: Schema.Literal('event'),
      seq: Schema.Int,
      name: Schema.String,
      payload: Schema.optionalKey(Schema.Unknown),
    }),
  ])
);

const decodeServerFrame = Schema.decodeUnknownOption(ServerFrame);

const encodeFrame = Schema.encodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

const closedReason = (
  detail = 'Socket connection was closed'
): SocketClosedReason => new SocketClosedReason({ detail });

const openConnection = Effect.fnUntraced(function* (
  settings: Settings,
  id: string
) {
  const { timeout, pingInterval, reconnectSchedule } = settings;
  const WebSocketImpl = settings.webSocket;
  const url = settings.url(id);
  const timeoutMillis = Duration.toMillis(timeout);
  const pingMillis = Duration.toMillis(pingInterval);
  const clock = yield* Clock.Clock;
  const connScope = yield* Scope.fork(yield* Effect.scope);
  const control = yield* Queue.unbounded<ControlCommand, Cause.Done>();

  const pingFiber = yield* FiberHandle.make<void, never>().pipe(
    Scope.provide(connScope)
  );

  const reconnectFiber = yield* FiberHandle.make<void, never>().pipe(
    Scope.provide(connScope)
  );

  let status: SocketStatus = 'disconnected';
  let socket: SocketClientWebSocket | undefined;
  let generation = 0;
  let nextId = 0;
  let lastSeq: number | undefined;
  let lastReceivedAt = 0;
  let reconnecting = false;

  let reconnectStep:
    | ((input: undefined) => Pull.Pull<unknown, never, unknown>)
    | undefined;

  let acknowledged = new Set<string>();
  const pending = new Map<string, PendingCall>();
  const nameCounts = new Map<string, number>();
  const sinks = new Set<EventSink>();
  const inFlightSubscribes = new Map<string, ReadonlyArray<string>>();
  const serverSubscribed = new Set<string>();
  const statusQueues = new Set<Queue.Queue<SocketStatus, Cause.Done>>();

  const setStatus = (next: SocketStatus): void => {
    if (status === next) {
      return;
    }

    status = next;

    for (const queue of statusQueues) {
      Queue.offerUnsafe(queue, next);

      if (next === 'closed') {
        Queue.endUnsafe(queue);
      }
    }
  };

  const failCall = (call: PendingCall, reason: SocketClientErrorReason) => {
    Deferred.doneUnsafe(
      call.deferred,
      Exit.fail(new SocketClientError({ method: call.method, reason }))
    );
  };

  const shutdown = (reason: SocketClientErrorReason): void => {
    if (status === 'closed') {
      return;
    }

    generation += 1;
    reconnecting = false;

    for (const call of pending.values()) {
      failCall(call, reason);
    }

    pending.clear();
    setStatus('closed');

    for (const sink of sinks) {
      Queue.endUnsafe(sink.queue);
    }

    sinks.clear();
    nameCounts.clear();
    inFlightSubscribes.clear();
    serverSubscribed.clear();
    acknowledged.clear();
    statusQueues.clear();
    const open = socket;
    socket = undefined;
    Queue.endUnsafe(control);

    try {
      open?.close(1000, 'Client closed');
    } catch {
      // Ignore close errors on already-closed or custom WebSocket implementations.
    }
  };

  /** Stops reconnecting after a protocol failure, which a retry cannot fix. */
  const abandon = (detail: string): void => {
    if (status === 'closed') {
      return;
    }

    Queue.offerUnsafe(control, { _tag: 'LogError', message: detail });
    shutdown(new SocketProtocolReason({ detail }));
  };

  /** Sends `text`, or logs and closes `ws` when `send` throws. */
  const safeSend = (ws: SocketClientWebSocket, text: string): boolean => {
    try {
      ws.send(text);

      return true;
    } catch (cause) {
      Queue.offerUnsafe(control, {
        _tag: 'LogWarning',
        message: 'Could not send a WebSocket frame',
        cause,
      });
    }

    try {
      ws.close();
    } catch {
      // The socket is already closed.
    }

    return false;
  };

  const subscribe = (): void => {
    if (status !== 'connected' || socket === undefined) {
      connect();

      return;
    }

    const names = [...nameCounts.keys()];
    const frameId = `subscribe:${++nextId}`;

    const text = encodeFrame({
      v: socketProtocolVersion,
      type: 'subscribe',
      id: frameId,
      names,
      since: lastSeq,
    });

    if (Option.isSome(text)) {
      inFlightSubscribes.set(frameId, names);

      if (!safeSend(socket, text.value)) {
        inFlightSubscribes.delete(frameId);
      }
    }
  };

  /** Sends unsent calls; opens the connection first when needed. */
  const flush = (): void => {
    if (status !== 'connected' || socket === undefined) {
      connect();

      return;
    }

    const open = socket;

    for (const call of pending.values()) {
      if (call.sent) {
        continue;
      }

      if (!safeSend(open, call.text)) {
        return;
      }

      call.sent = true;
    }
  };

  const opened = (current: number): void => {
    lastReceivedAt = clock.currentTimeMillisUnsafe();
    reconnectStep = undefined;
    setStatus('connected');
    Queue.offerUnsafe(control, { _tag: 'StartPing', generation: current });

    if (nameCounts.size > 0) {
      subscribe();
    } else {
      acknowledged.clear();
    }

    flush();
  };

  const subscribed = (frameId: string, seq: number, replayed: boolean) => {
    lastSeq = seq;
    const names = inFlightSubscribes.get(frameId) ?? [];
    inFlightSubscribes.delete(frameId);

    const fresh = new Set(
      replayed ? names.filter((name) => !acknowledged.has(name)) : names
    );

    acknowledged = new Set(names);
    serverSubscribed.clear();
    const later = [...inFlightSubscribes.values()];

    for (const name of names) {
      if (
        nameCounts.has(name) &&
        later.every((laterNames) => laterNames.includes(name))
      ) {
        serverSubscribed.add(name);
      }
    }

    for (const sink of sinks) {
      const resync: Array<string> = [];

      for (const name of sink.names.keys()) {
        if (!sink.pendingInitial.has(name)) {
          if (fresh.has(name)) {
            resync.push(name);
          }
        } else if (serverSubscribed.has(name)) {
          sink.pendingInitial.delete(name);
          resync.push(name);
        }
      }

      if (resync.length > 0) {
        Queue.offerUnsafe(sink.queue, { _tag: 'Resync', names: resync });
      }
    }
  };

  const receive = (data: SocketMessageData): void => {
    lastReceivedAt = clock.currentTimeMillisUnsafe();

    if (!Predicate.isString(data) || data.length > socketMaxFrameLength) {
      abandon('Received an invalid frame');

      return;
    }

    if (data === pongText) {
      return;
    }

    const decoded = decodeServerFrame(data);

    if (Option.isNone(decoded)) {
      abandon('Received an invalid frame');

      return;
    }

    const frame = decoded.value;

    switch (frame.type) {
      case 'event':
        lastSeq = frame.seq;

        for (const sink of sinks) {
          const name = sink.names.get(frame.name);

          if (name !== undefined) {
            Queue.offerUnsafe(sink.queue, {
              _tag: 'Event',
              name,
              payload: frame.payload,
            });
          }
        }

        return;
      case 'subscribed':
        subscribed(frame.id, frame.seq, frame.replayed);

        return;
      case 'result': {
        const call = pending.get(frame.id);

        if (call !== undefined) {
          pending.delete(frame.id);
          Deferred.doneUnsafe(call.deferred, Exit.succeed(frame.output));
        }

        return;
      }

      case 'error': {
        if (inFlightSubscribes.delete(frame.id)) {
          Queue.offerUnsafe(control, {
            _tag: 'LogWarning',
            message: 'The server rejected an event subscription',
            cause: frame.error,
          });

          return;
        }

        const call = pending.get(frame.id);

        if (call !== undefined) {
          pending.delete(frame.id);

          failCall(
            call,
            new SocketRemoteReason({
              remoteName: frame.error.name,
              detail: frame.error.message,
            })
          );
        }

        return;
      }
    }
  };

  const disconnected = (code: number): void => {
    socket = undefined;
    inFlightSubscribes.clear();
    serverSubscribed.clear();

    for (const [callId, call] of pending) {
      if (!call.sent) {
        continue;
      }

      pending.delete(callId);

      failCall(
        call,
        new SocketConnectionLostReason({
          method: call.method,
          detail: `Connection lost while "${call.method}" was in flight`,
        })
      );
    }

    if (code === socketProtocolErrorCode) {
      abandon('Server rejected the protocol');

      return;
    }

    setStatus('disconnected');
    reconnecting = true;
    Queue.offerUnsafe(control, { _tag: 'ScheduleReconnect', generation });
  };

  /** Opens a socket unless one is open, opening, or waiting on the reconnect schedule. */
  const connect = (): void => {
    if (status !== 'disconnected' || reconnecting) {
      return;
    }

    setStatus('connecting');
    const current = ++generation;
    const isCurrent = () => current === generation;
    let next: SocketClientWebSocket;

    try {
      next = new WebSocketImpl(url);
    } catch (cause) {
      Queue.offerUnsafe(control, {
        _tag: 'LogWarning',
        message: 'Could not open the WebSocket',
        cause,
      });
      shutdown(
        new SocketUnknownReason({ detail: 'Could not open the WebSocket' })
      );

      return;
    }

    socket = next;

    next.addEventListener('open', () => {
      if (isCurrent()) {
        opened(current);
      }
    });
    next.addEventListener('message', (event) => {
      if (isCurrent()) {
        receive(event.data);
      }
    });
    next.addEventListener('close', (event) => {
      if (isCurrent()) {
        disconnected(event.code);
      }
    });
    next.addEventListener('error', () => {
      if (isCurrent()) {
        next.close();
      }
    });
  };

  const reconnect = (current: number, again: boolean): void => {
    if (current !== generation || status !== 'disconnected') {
      return;
    }

    reconnecting = false;

    if (again) {
      connect();
    } else {
      shutdown(
        closedReason(
          'Socket connection was closed after the reconnect schedule ended'
        )
      );
    }
  };

  const pingLoop = Effect.fnUntraced(function* (current: number) {
    for (;;) {
      yield* Effect.sleep(pingInterval);
      const open = socket;

      if (current !== generation || open === undefined) {
        return;
      }

      const now = yield* Clock.currentTimeMillis;

      if (now - lastReceivedAt > pingMillis * 2) {
        open.close(4000, 'Keep-alive timeout');

        return;
      }

      if (!safeSend(open, pingText)) {
        return;
      }
    }
  });

  const scheduleReconnect = Effect.fnUntraced(function* (current: number) {
    yield* FiberHandle.clear(pingFiber);

    if (current !== generation || status !== 'disconnected') {
      return;
    }

    if (reconnectStep === undefined) {
      reconnectStep = yield* Schedule.toStepWithSleep(reconnectSchedule);
    }

    const step = reconnectStep(undefined).pipe(
      Effect.as(true),
      Pull.catchDone(() => Effect.succeed(false)),
      Effect.flatMap((again) => Effect.sync(() => reconnect(current, again)))
    );

    yield* FiberHandle.run(reconnectFiber, step, { startImmediately: true });
  });

  const handle = (command: ControlCommand): Effect.Effect<void> =>
    Match.valueTags(command, {
      StartPing: ({ generation: current }) =>
        current === generation && status === 'connected'
          ? Effect.asVoid(
              FiberHandle.run(pingFiber, pingLoop(current), {
                startImmediately: true,
              })
            )
          : Effect.void,
      ScheduleReconnect: ({ generation: current }) =>
        scheduleReconnect(current),
      LogWarning: ({ message, cause }) => Effect.logWarning(message, cause),
      LogError: ({ message }) => Effect.logError(message),
    });

  // `control` ends on shutdown after its queued commands drain; closing
  // `connScope` then stops the ping and reconnect fibers and this one.
  yield* Queue.take(control).pipe(
    Effect.flatMap(handle),
    Effect.forever,
    Pull.catchDone(() => Scope.close(connScope, Exit.void)),
    Effect.forkIn(connScope)
  );

  yield* Scope.addFinalizer(
    connScope,
    Effect.sync(() => shutdown(closedReason()))
  );

  const register = <Input>(
    method: string,
    input: Input
  ): Effect.Effect<
    { readonly callId: string; readonly call: PendingCall },
    SocketClientError
  > => {
    if (status === 'closed') {
      return Effect.fail(
        new SocketClientError({ method, reason: closedReason() })
      );
    }

    const callId = String(++nextId);

    const text = encodeFrame({
      v: socketProtocolVersion,
      type: 'call',
      id: callId,
      method,
      input,
    });

    if (Option.isNone(text) || text.value.length > socketMaxFrameLength) {
      return Effect.fail(
        new SocketClientError({
          method,
          reason: new SocketProtocolReason({
            detail: `The input of "${method}" is not JSON or exceeds ${socketMaxFrameLength} characters`,
          }),
        })
      );
    }

    const call: PendingCall = {
      method,
      text: text.value,
      sent: false,
      deferred: Deferred.makeUnsafe<unknown, SocketClientError>(),
    };

    pending.set(callId, call);
    flush();

    return Effect.succeed({ callId, call });
  };

  const send: Invoke<SocketClientError, never> = (method, input) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => register(method, input)),
      ({ call }) =>
        Deferred.await(call.deferred).pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new SocketClientError({
                  method,
                  reason: new SocketTimeoutReason({
                    method,
                    detail: `"${method}" timed out after ${timeoutMillis}ms`,
                  }),
                })
              ),
          })
        ),
      ({ callId }) =>
        Effect.sync(() => {
          pending.delete(callId);
        })
    );

  const attach = (
    names: ReadonlyArray<EventName>,
    queue: Queue.Queue<WireEvent, Cause.Done>
  ): EventSink | undefined => {
    if (status === 'closed') {
      Queue.endUnsafe(queue);

      return undefined;
    }

    const sink: EventSink = {
      names: new Map(names.map((name) => [String(name), name])),
      pendingInitial: new Set(),
      queue,
    };

    const immediate: Array<string> = [];
    let needsSubscribe = false;

    for (const name of sink.names.keys()) {
      const previous = nameCounts.get(name) ?? 0;
      nameCounts.set(name, previous + 1);

      if (previous === 0) {
        needsSubscribe = true;
        sink.pendingInitial.add(name);
      } else if (serverSubscribed.has(name)) {
        immediate.push(name);
      } else {
        sink.pendingInitial.add(name);
      }
    }

    sinks.add(sink);

    if (immediate.length > 0) {
      Queue.offerUnsafe(queue, { _tag: 'Resync', names: immediate });
    }

    if (needsSubscribe) {
      subscribe();
    }

    return sink;
  };

  const detach = (sink: EventSink | undefined): void => {
    if (sink === undefined || !sinks.delete(sink)) {
      return;
    }

    let removed = false;

    for (const name of sink.names.keys()) {
      const remaining = (nameCounts.get(name) ?? 1) - 1;

      if (remaining > 0) {
        nameCounts.set(name, remaining);

        continue;
      }

      nameCounts.delete(name);
      serverSubscribed.delete(name);
      removed = true;
    }

    if (removed && status === 'connected') {
      subscribe();
    }
  };

  const connection: OpenConnection = {
    send,
    status: Effect.sync(() => status),
    statusChanges: Stream.callback<SocketStatus>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          Queue.offerUnsafe(queue, status);

          if (status === 'closed') {
            Queue.endUnsafe(queue);
          } else {
            statusQueues.add(queue);
          }
        }),
        () =>
          Effect.sync(() => {
            statusQueues.delete(queue);
          })
      )
    ),
    events: (names) =>
      Stream.callback<WireEvent>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => attach(names, queue)),
          (sink) => Effect.sync(() => detach(sink))
        )
      ),
    close: Scope.close(connScope, Exit.void),
  };

  return connection;
});

const typedConnection = <Socket extends AnyDurabilitySocket, E, R>(
  connection: OpenConnection,
  invoke: Invoke<E, R>
): EffectSocketConnection<Socket, E, R> => {
  // SAFETY: the get trap returns a method for every string key except `then`,
  // so the empty target is never read and the proxy is never a thenable.
  const rpc = new Proxy({} as EffectRpcMethods<InboundOf<Socket>, E, R>, {
    get: (_target, method) =>
      Predicate.isString(method) && method !== 'then'
        ? <Input>(input?: Input) =>
            invoke(method, input).pipe(
              Effect.withSpan('durability.socket.rpc', {
                attributes: { 'rpc.method': method },
              })
            )
        : undefined,
  });

  return {
    rpc,
    status: connection.status,
    statusChanges: connection.statusChanges,
    events: (...names) =>
      // SAFETY: the stream carries only events named in `names`, each with the
      // payload the server declared for that name.
      connection.events(names) as Stream.Stream<
        SocketClientEvent<OutboundOf<Socket>, (typeof names)[number]>
      >,
    close: connection.close,
  };
};

const makeClient = <Socket extends AnyDurabilitySocket, E, R>(
  settings: Settings,
  wrap: (send: Invoke<SocketClientError, never>) => Invoke<E, R>
): EffectSocketClient<Socket, E, R> => ({
  with: <E2, R2>(middleware: SocketMiddleware<E, R, E2, R2>) =>
    makeClient<Socket, E2, R2>(settings, (send) => {
      const inner = wrap(send);

      return (method, input) =>
        Effect.suspend(() =>
          middleware({
            method,
            input,
            next: <Input = undefined>(...args: ReadonlyArray<Input>) =>
              inner(method, args.length === 0 ? input : args[0]),
          })
        );
    }),
  connect: (id) =>
    Effect.map(openConnection(settings, id), (connection) =>
      typedConnection<Socket, E, R>(connection, wrap(connection.send))
    ),
});

const positiveDuration = (
  name: string,
  input: Duration.Input
): Duration.Duration => {
  const duration = Duration.fromInput(input);

  if (
    Option.isSome(duration) &&
    Duration.isFinite(duration.value) &&
    Duration.isPositive(duration.value)
  ) {
    return duration.value;
  }

  throw new RangeError(`\`${name}\` must be a finite, positive duration`);
};

const defaultWebSocket = (): (new (url: string) => SocketClientWebSocket) => {
  if (!('WebSocket' in globalThis)) {
    throw new Error(
      'No WebSocket implementation; pass `webSocket` in the client config'
    );
  }

  return WebSocket;
};

/**
 * Creates an Effect WebSocket client for a `DurabilitySocket` or
 * `EffectSocket`. Connections open lazily, reconnect on `reconnectSchedule`,
 * and resubscribe from the last seen event.
 *
 * @example
 * ```ts
 * const client = SocketClient.make<TodoList['socket']>({
 *   url: (id) => `wss://example.com/todos/${id}`,
 * });
 * const program = Effect.gen(function* () {
 *   const conn = yield* client.connect('personal');
 *   const todos = yield* conn.rpc.list();
 * });
 * ```
 */
export const make = <Socket extends AnyDurabilitySocket>(
  config: SocketClientConfig
): EffectSocketClient<Socket> => {
  const {
    url,
    timeout = '2 minutes',
    pingInterval = '30 seconds',
    reconnectSchedule = defaultReconnectSchedule,
    webSocket,
  } = config;

  return makeClient<Socket, SocketClientError, never>(
    {
      url,
      timeout: positiveDuration('timeout', timeout),
      pingInterval: positiveDuration('pingInterval', pingInterval),
      reconnectSchedule,
      webSocket: webSocket ?? defaultWebSocket(),
    },
    (send) => send
  );
};
