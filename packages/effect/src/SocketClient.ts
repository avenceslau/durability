import {
  DurabilitySocketClient,
  SocketClosedError,
  SocketConnectionLostError,
  SocketProtocolError,
  SocketRemoteError,
  SocketTimeoutError,
  logging,
  type AnyDurabilitySocket,
  type DurabilitySocketClientConfig,
  type InboundOf,
  type OutboundOf,
  type SocketCallLog,
  type SocketConnection,
  type SocketInboundInput,
  type SocketInboundOutput,
  type SocketMessageMaps,
  type SocketOutboundPayload,
  type SocketResync,
  type SocketStatus,
  type SocketTransform,
} from 'durability/client';
import { Effect, Option, Predicate, Queue, Schema, Stream } from 'effect';
import type { Scope } from 'effect';

export {
  SocketClosedError,
  SocketConnectionLostError,
  SocketProtocolError,
  SocketRemoteError,
  SocketTimeoutError,
  logging,
};

export type {
  AnyDurabilitySocket,
  DurabilitySocketClientConfig,
  InboundOf,
  OutboundOf,
  SocketCallLog,
  SocketConnection,
  SocketInboundInput,
  SocketInboundOutput,
  SocketMessageMaps,
  SocketOutboundPayload,
  SocketResync,
  SocketStatus,
  SocketTransform,
};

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

/** A call did not receive a reply within `timeoutMs`. */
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

/** The server sent a frame the client could not interpret. */
export class SocketProtocolReason extends Schema.TaggedError<SocketProtocolReason>(
  '@durability/effect/SocketClient/SocketProtocolReason'
)('Protocol', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A server-side inbound handler rejected with a serialized error. */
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

/** An unexpected client-side error outside the known socket error classes. */
export class SocketUnknownReason extends Schema.TaggedError<SocketUnknownReason>(
  '@durability/effect/SocketClient/SocketUnknownReason'
)('Unknown', {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Schema union of `SocketClientError` reasons. */
export const SocketClientErrorReason = Schema.Union([
  SocketClosedReason,
  SocketConnectionLostReason,
  SocketTimeoutReason,
  SocketProtocolReason,
  SocketRemoteReason,
  SocketUnknownReason,
]);

/** Discriminated reason carried by `SocketClientError` for `Effect.catchReason`. */
export type SocketClientErrorReason = typeof SocketClientErrorReason.Type;

/**
 * Tagged error raised when an Effect WebSocket RPC call fails.
 *
 * Narrow specific failure modes with Effect v4 `Effect.catchReason`:
 * `Effect.catchReason('SocketClientError', 'Timeout', ...)`.
 */
export class SocketClientError extends Schema.TaggedError<SocketClientError>(
  '@durability/effect/SocketClient/SocketClientError'
)('SocketClientError', {
  method: Schema.String,
  reason: SocketClientErrorReason,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.reason.message;
  }
}

const safeMessage = (cause: unknown): string => {
  if (cause instanceof Error) {
    return cause.message;
  }

  try {
    return String(cause);
  } catch {
    return 'Unknown socket client error';
  }
};

const toSocketClientError = (
  method: string,
  cause: unknown
): SocketClientError => {
  let reason: SocketClientErrorReason;

  if (cause instanceof SocketClosedError) {
    reason = new SocketClosedReason({ detail: cause.message });
  } else if (cause instanceof SocketConnectionLostError) {
    reason = new SocketConnectionLostReason({
      method,
      detail: cause.message,
    });
  } else if (cause instanceof SocketTimeoutError) {
    reason = new SocketTimeoutReason({ method, detail: cause.message });
  } else if (cause instanceof SocketProtocolError) {
    reason = new SocketProtocolReason({ detail: cause.message });
  } else if (cause instanceof SocketRemoteError) {
    reason = new SocketRemoteReason({
      remoteName: cause.name,
      detail: cause.message,
    });
  } else {
    reason = new SocketUnknownReason({ detail: safeMessage(cause) });
  }

  return new SocketClientError({ method, reason, cause });
};

type EffectRpcMethod<Input, Output> = [Input] extends [void]
  ? () => Effect.Effect<Output, SocketClientError>
  : (input: Input) => Effect.Effect<Output, SocketClientError>;

/** Typed Effect RPC surface derived from a server socket's inbound handlers. */
export type EffectRpcMethods<Inbound> = {
  readonly [Method in Exclude<keyof Inbound, symbol | 'then'>]: EffectRpcMethod<
    SocketInboundInput<Inbound[Method]>,
    SocketInboundOutput<Inbound[Method]>
  >;
};

/** Ordered item yielded by `EffectSocketConnection.events(...)`. */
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

/** One Effect-wrapped WebSocket connection to a Durable Object. */
export interface EffectSocketConnection<Socket extends AnyDurabilitySocket> {
  /** Underlying `SocketConnection` for direct Promise/callback interop. */
  readonly raw: SocketConnection<Socket>;
  /**
   * Typed RPC methods returning `Effect<Output, SocketClientError>`.
   *
   * Interrupting an RPC Effect detaches the calling fiber; the wire protocol
   * has no per-call cancellation, so a queued or in-flight call may still be
   * sent and execute on the server.
   */
  readonly rpc: EffectRpcMethods<InboundOf<Socket>>;
  /** Reads the current connection status. */
  readonly status: Effect.Effect<SocketStatus>;
  /**
   * Stream of connection status updates, emitting the current status
   * immediately and ending once the connection enters `'closed'`.
   */
  readonly statusChanges: Stream.Stream<SocketStatus>;
  /**
   * Subscribes to one or more outbound event names in a single ordered stream
   * alongside scoped `'Resync'` notices, preserving server wire order between
   * replayed events and resync boundaries. Ends cleanly when the connection
   * closes.
   */
  readonly events: <
    const Names extends readonly [
      Exclude<keyof OutboundOf<Socket>, symbol>,
      ...Exclude<keyof OutboundOf<Socket>, symbol>[],
    ],
  >(
    ...names: Names
  ) => Stream.Stream<SocketClientEvent<OutboundOf<Socket>, Names[number]>>;
  /** Permanently closes the connection and rejects outstanding calls. */
  readonly close: Effect.Effect<void>;
}

/** Browser-safe Effect WebSocket client for a `DurabilitySocket` or `EffectSocket`. */
export interface EffectSocketClient<Socket extends AnyDurabilitySocket> {
  /** Underlying `DurabilitySocketClient` instance. */
  readonly raw: DurabilitySocketClient<Socket>;
  /** Returns a new client that also applies `transform` around every RPC call. */
  readonly with: (transform: SocketTransform) => EffectSocketClient<Socket>;
  /**
   * Opens a scoped connection to the Durable Object identified by `id`. The
   * underlying WebSocket opens lazily on the first RPC or event subscription
   * and closes automatically when the `Scope` finalizes.
   */
  readonly connect: (
    id: string
  ) => Effect.Effect<EffectSocketConnection<Socket>, never, Scope.Scope>;
}

const wrapRpcMethod = <
  Socket extends AnyDurabilitySocket,
  Method extends Extract<keyof InboundOf<Socket>, string>,
>(
  raw: SocketConnection<Socket>,
  method: Method
) => {
  const invoke = raw.rpc[method];

  return (input: SocketInboundInput<InboundOf<Socket>[Method]>) =>
    Effect.tryPromise({
      try: () =>
        // SAFETY: `raw.rpc[method]` accepts `SocketInboundInput<InboundOf<Socket>[Method]>`,
        // with `undefined` omitted for zero-argument methods.
        (
          invoke as (
            arg: typeof input
          ) => Promise<SocketInboundOutput<InboundOf<Socket>[Method]>>
        )(input),
      catch: (cause) => toSocketClientError(method, cause),
    });
};

const subscribeOutboundEvent = <
  Socket extends AnyDurabilitySocket,
  Name extends Exclude<keyof OutboundOf<Socket>, symbol>,
>(
  raw: SocketConnection<Socket>,
  name: Name,
  handler: (payload: SocketOutboundPayload<OutboundOf<Socket>[Name]>) => void
): (() => void) => {
  // SAFETY: `raw.on` is a Proxy returning a subscriber for every stringified
  // outbound event name, delivering `SocketOutboundPayload<OutboundOf<Socket>[Name]>`.
  const subscribe = raw.on[
    `${name}` as Extract<keyof OutboundOf<Socket>, string>
  ] as (
    fn: (payload: SocketOutboundPayload<OutboundOf<Socket>[Name]>) => void
  ) => () => void;

  return subscribe(handler);
};

type TrackedHandler = (payload: never) => void;

type RawOutboundSubscribe = (handler: TrackedHandler) => () => void;

type ClientWebSocketCtor = NonNullable<
  DurabilitySocketClientConfig['webSocket']
>;

type ClientWebSocket = InstanceType<ClientWebSocketCtor>;

const subscribeFrameSchema = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    type: Schema.Literal('subscribe'),
    id: Schema.String,
    names: Schema.Array(Schema.String),
  })
);

const serverAckFrameSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      v: Schema.Literal(1),
      type: Schema.Literal('subscribed'),
      id: Schema.String,
      seq: Schema.Int,
      replayed: Schema.Boolean,
    }),
    Schema.Struct({
      v: Schema.Literal(1),
      type: Schema.Literal('error'),
      id: Schema.String,
    }),
  ])
);

const decodeSubscribeFrame = Schema.decodeUnknownOption(subscribeFrameSchema);

const decodeServerAckFrame = Schema.decodeUnknownOption(serverAckFrameSchema);

type SubscribedNotification = {
  readonly fresh: ReadonlySet<string>;
  readonly settledNames: ReadonlySet<string>;
};

type SubscribedObserver = {
  readonly serverSubscribedNames: ReadonlySet<string>;
  readonly onSubscribed: (
    listener: (notification: SubscribedNotification) => void
  ) => () => void;
  readonly notifyUnsubscribed: (name: string) => void;
  readonly clearServerSubscribedNames: () => void;
  readonly clearConnectionState: () => void;
};

const createObservedConnection = <Socket extends AnyDurabilitySocket>(
  config: DurabilitySocketClientConfig,
  transforms: ReadonlyArray<SocketTransform>,
  id: string
): EffectSocketConnection<Socket> => {
  const BaseWebSocket = config.webSocket ?? WebSocket;
  const activeHandlers = new Map<string, Set<TrackedHandler>>();
  const serverSubscribedNames = new Set<string>();

  const subscribedListeners = new Set<
    (notification: SubscribedNotification) => void
  >();

  let acknowledged = new Set<string>();
  let activeSocket: ClientWebSocket | undefined;
  let connectionClosed = false;

  const handleSubscribed = (
    names: ReadonlyArray<string>,
    replayed: boolean,
    remainingInFlight: ReadonlyMap<string, ReadonlyArray<string>>
  ): void => {
    const fresh = new Set<string>(
      replayed ? names.filter((name) => !acknowledged.has(name)) : names
    );

    acknowledged = new Set(names);
    serverSubscribedNames.clear();

    for (const name of names) {
      if (!activeHandlers.has(name)) {
        continue;
      }

      let excludedLater = false;

      for (const pendingNames of remainingInFlight.values()) {
        if (!pendingNames.includes(name)) {
          excludedLater = true;

          break;
        }
      }

      if (!excludedLater) {
        serverSubscribedNames.add(name);
      }
    }

    const notification: SubscribedNotification = {
      fresh,
      settledNames: new Set(serverSubscribedNames),
    };

    for (const listener of subscribedListeners) {
      listener(notification);
    }
  };

  class ObservedWebSocket {
    readonly #inner: ClientWebSocket;
    readonly #inFlightSubscribes = new Map<string, ReadonlyArray<string>>();

    constructor(url: string) {
      this.#inner = new BaseWebSocket(url);
      activeSocket = this.#inner;
    }

    // SAFETY: delegates all `WebSocket.addEventListener` overloads to `#inner`,
    // tapping only `'message'` function listeners to observe `subscribed` frames.
    addEventListener: ClientWebSocket['addEventListener'] = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      if (type !== 'message' || !Predicate.isFunction(listener)) {
        this.#inner.addEventListener(type, listener, options);

        return;
      }

      const wrapped: EventListener = (event) => {
        listener(event);

        if (
          connectionClosed ||
          activeSocket !== this.#inner ||
          !('data' in event) ||
          !Predicate.isString(event.data)
        ) {
          return;
        }

        const frame = decodeServerAckFrame(event.data);

        if (Option.isNone(frame)) {
          return;
        }

        if (frame.value.type === 'error') {
          this.#inFlightSubscribes.delete(frame.value.id);

          return;
        }

        const names = this.#inFlightSubscribes.get(frame.value.id) ?? [];

        this.#inFlightSubscribes.delete(frame.value.id);
        handleSubscribed(names, frame.value.replayed, this.#inFlightSubscribes);
      };

      this.#inner.addEventListener(type, wrapped, options);
    }) as ClientWebSocket['addEventListener'];

    // SAFETY: delegates all `WebSocket.send` overloads (DOM + Workers) to `#inner`,
    // inspecting only string frames to record outgoing `subscribe` ids.
    send: ClientWebSocket['send'] = ((
      data: Parameters<ClientWebSocket['send']>[0]
    ) => {
      if (
        !connectionClosed &&
        activeSocket === this.#inner &&
        Predicate.isString(data)
      ) {
        const frame = decodeSubscribeFrame(data);

        if (Option.isSome(frame)) {
          this.#inFlightSubscribes.set(frame.value.id, frame.value.names);
        }
      }

      this.#inner.send(data);
    }) as ClientWebSocket['send'];

    close(...args: Parameters<ClientWebSocket['close']>): void {
      this.#inner.close(...args);
    }
  }

  let observedClient = new DurabilitySocketClient<Socket>({
    ...config,
    webSocket: ObservedWebSocket,
  });

  for (const transform of transforms) {
    observedClient = observedClient.with(transform);
  }

  const rawConnection = observedClient.connect(id);

  const observer: SubscribedObserver = {
    serverSubscribedNames,
    onSubscribed: (listener) => {
      subscribedListeners.add(listener);

      return () => {
        subscribedListeners.delete(listener);
      };
    },
    notifyUnsubscribed: (name) => {
      serverSubscribedNames.delete(name);
    },
    clearServerSubscribedNames: () => {
      serverSubscribedNames.clear();
    },
    clearConnectionState: () => {
      connectionClosed = true;
      activeSocket = undefined;
      acknowledged.clear();
      activeHandlers.clear();
      serverSubscribedNames.clear();
      subscribedListeners.clear();
    },
  };

  return wrapConnection(rawConnection, activeHandlers, observer);
};

const wrapConnection = <Socket extends AnyDurabilitySocket>(
  rawConnection: SocketConnection<Socket>,
  activeHandlers: Map<string, Set<TrackedHandler>>,
  observer: SubscribedObserver
): EffectSocketConnection<Socket> => {
  rawConnection.on.status((nextStatus) => {
    if (nextStatus === 'closed') {
      observer.clearConnectionState();

      return;
    }

    if (nextStatus !== 'connected') {
      observer.clearServerSubscribedNames();
    }
  });

  const trackOutboundSubscribe = (
    name: string,
    subscribe: RawOutboundSubscribe
  ): RawOutboundSubscribe => {
    return (handler) => {
      if (rawConnection.status === 'closed') {
        return subscribe(handler);
      }

      let handlers = activeHandlers.get(name);

      if (!handlers) {
        handlers = new Set();
        activeHandlers.set(name, handlers);
      }

      handlers.add(handler);

      const stop = subscribe(handler);

      return () => {
        handlers.delete(handler);

        if (handlers.size === 0 && activeHandlers.get(name) === handlers) {
          activeHandlers.delete(name);
          observer.notifyUnsubscribed(name);
        }

        stop();
      };
    };
  };

  const trackedOn = new Proxy(rawConnection.on, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);

      if (
        !Predicate.isString(key) ||
        key === 'status' ||
        key === 'resync' ||
        !Predicate.isFunction(value)
      ) {
        return value;
      }

      // SAFETY: every non-`status`/`resync` string property on `raw.on` is an
      // outbound event subscriber `(handler) => () => void`.
      return trackOutboundSubscribe(key, value as RawOutboundSubscribe);
    },
  });

  const raw: SocketConnection<Socket> = {
    rpc: rawConnection.rpc,
    on: trackedOn,
    get status() {
      return rawConnection.status;
    },
    close: () => {
      rawConnection.close();
    },
  };

  // SAFETY: the get trap returns an Effect-returning RPC method for every
  // string key (excluding `then` so the proxy is never treated as a Thenable).
  const rpc = new Proxy({} as EffectRpcMethods<InboundOf<Socket>>, {
    get: (_target, method) => {
      if (!Predicate.isString(method) || method === 'then') {
        return undefined;
      }

      // SAFETY: `raw.rpc` handles any string method name on `InboundOf<Socket>`.
      return wrapRpcMethod(
        raw,
        method as Extract<keyof InboundOf<Socket>, string>
      );
    },
  });

  const statusChanges: Stream.Stream<SocketStatus> = Stream.callback((queue) =>
    Effect.gen(function* () {
      const unsubscribe = raw.on.status((nextStatus) => {
        Queue.offerUnsafe(queue, nextStatus);

        if (nextStatus === 'closed') {
          Queue.endUnsafe(queue);
        }
      });

      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    })
  );

  const events = <
    const Names extends readonly [
      Exclude<keyof OutboundOf<Socket>, symbol>,
      ...Exclude<keyof OutboundOf<Socket>, symbol>[],
    ],
  >(
    ...names: Names
  ): Stream.Stream<SocketClientEvent<OutboundOf<Socket>, Names[number]>> =>
    Stream.callback((queue) =>
      Effect.gen(function* () {
        const cleanups: Array<() => void> = [];

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const stop of cleanups) {
              stop();
            }
          })
        );

        let closed = false;

        const stopStatus = raw.on.status((nextStatus) => {
          if (nextStatus === 'closed') {
            closed = true;
            Queue.endUnsafe(queue);
          }
        });

        cleanups.push(stopStatus);

        if (closed) {
          return;
        }

        const seen = new Set<string>();
        const uniqueNames: Array<Names[number]> = [];

        for (const name of names) {
          const wireName = `${name}`;

          if (!seen.has(wireName)) {
            seen.add(wireName);
            uniqueNames.push(name);
          }
        }

        const needsInitialResync = new Set<string>();

        const stopSubscribed = observer.onSubscribed(
          ({ fresh, settledNames }) => {
            const relevant: Array<`${Names[number]}`> = [];

            for (const name of uniqueNames) {
              const wireName: `${Names[number]}` = `${name}`;

              if (needsInitialResync.has(wireName)) {
                if (settledNames.has(wireName)) {
                  needsInitialResync.delete(wireName);
                  relevant.push(wireName);
                }
              } else if (fresh.has(wireName)) {
                relevant.push(wireName);
              }
            }

            if (relevant.length > 0) {
              Queue.offerUnsafe(queue, {
                _tag: 'Resync',
                names: relevant,
              });
            }
          }
        );

        cleanups.push(stopSubscribed);

        const immediateResync: Array<`${Names[number]}`> = [];

        for (const name of uniqueNames) {
          const wireName: `${Names[number]}` = `${name}`;

          if (
            activeHandlers.has(wireName) &&
            observer.serverSubscribedNames.has(wireName)
          ) {
            immediateResync.push(wireName);
          } else {
            needsInitialResync.add(wireName);
          }
        }

        if (immediateResync.length > 0) {
          Queue.offerUnsafe(queue, {
            _tag: 'Resync',
            names: immediateResync,
          });
        }

        const attachEvent = <Name extends Names[number]>(name: Name): void => {
          const stopEvent = subscribeOutboundEvent(raw, name, (payload) => {
            const item = {
              _tag: 'Event' as const,
              name,
              payload,
            };

            // SAFETY: `item` is the exact `{ _tag: 'Event', name: Name, payload }`
            // member of `SocketClientEvent<OutboundOf<Socket>, Names[number]>`.
            Queue.offerUnsafe(
              queue,
              item as SocketClientEvent<OutboundOf<Socket>, Names[number]>
            );
          });

          cleanups.push(stopEvent);
        };

        for (const name of uniqueNames) {
          attachEvent(name);
        }
      })
    );

  return {
    raw,
    rpc,
    status: Effect.sync(() => raw.status),
    statusChanges,
    events,
    close: Effect.sync(() => {
      raw.close();
    }),
  };
};

const wrapClient = <Socket extends AnyDurabilitySocket>(
  config: DurabilitySocketClientConfig,
  transforms: ReadonlyArray<SocketTransform>,
  raw: DurabilitySocketClient<Socket>
): EffectSocketClient<Socket> => ({
  raw,
  with: (transform) =>
    wrapClient(config, [...transforms, transform], raw.with(transform)),
  connect: (id) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        createObservedConnection<Socket>(config, transforms, id)
      ),
      (connection) => connection.close
    ),
});

const snapshotConfig = (
  config: DurabilitySocketClientConfig
): DurabilitySocketClientConfig => {
  const { url, timeoutMs, pingIntervalMs, webSocket } = config;
  const snapshot: DurabilitySocketClientConfig = { url };

  if (timeoutMs !== undefined) {
    snapshot.timeoutMs = timeoutMs;
  }

  if (pingIntervalMs !== undefined) {
    snapshot.pingIntervalMs = pingIntervalMs;
  }

  if (webSocket !== undefined) {
    snapshot.webSocket = webSocket;
  }

  return snapshot;
};

/**
 * Creates a browser-safe Effect WebSocket client for a `DurabilitySocket` or
 * `EffectSocket`.
 */
export const make = <Socket extends AnyDurabilitySocket>(
  config: DurabilitySocketClientConfig
): EffectSocketClient<Socket> => {
  const snapshot = snapshotConfig(config);

  return wrapClient(snapshot, [], new DurabilitySocketClient<Socket>(snapshot));
};
