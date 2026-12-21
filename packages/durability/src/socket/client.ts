import { isString } from '../shared/predicates.js';
import type {
  AnyDurabilitySocket,
  InboundOf,
  OutboundOf,
  SocketInboundInput,
  SocketInboundOutput,
  SocketOutboundPayload,
} from './protocol.js';
import {
  Connection,
  type SocketStatus,
  type SocketTransform,
  type SocketResync,
  type DurabilitySocketClientConfig,
} from './connection.js';

export type {
  SocketStatus,
  SocketTransform,
  SocketResync,
  DurabilitySocketClientConfig,
} from './connection.js';

type RpcMethod<Input, Output> = [Input] extends [void]
  ? () => Promise<Output>
  : (input: Input) => Promise<Output>;

type RpcMethods<Inbound> = {
  [Method in keyof Inbound]: RpcMethod<
    SocketInboundInput<Inbound[Method]>,
    SocketInboundOutput<Inbound[Method]>
  >;
};

type EventHandlers<Outbound> = {
  [Name in keyof Outbound]: (
    handler: (payload: SocketOutboundPayload<Outbound[Name]>) => void
  ) => () => void;
} & {
  /** Observes connection status; the handler runs immediately with the current value. */
  status: (handler: (status: SocketStatus) => void) => () => void;
  /**
   * Fires when subscribers to `names` have no continuous history: on their
   * first subscription, and whenever missed events could not be replayed.
   * Rebuild their state from a snapshot.
   */
  resync: (handler: (info: SocketResync) => void) => () => void;
};

/** One connection to one Durable Object. */
export type SocketConnection<Socket extends AnyDurabilitySocket> = {
  rpc: RpcMethods<InboundOf<Socket>>;
  on: EventHandlers<OutboundOf<Socket>>;
  readonly status: SocketStatus;
  /** Permanently closes the connection and rejects outstanding calls. */
  close(): void;
};

const defaultWebSocket = (): (new (url: string) => WebSocket) => {
  if (typeof WebSocket === 'undefined') {
    throw new Error(
      'No WebSocket implementation; pass `webSocket` in the client config'
    );
  }

  return WebSocket;
};

/**
 * Browser client for a {@link DurabilitySocket}. Connections open lazily,
 * reconnect with jittered backoff, and resubscribe from the last seen event.
 *
 * @example
 * ```ts
 * const client = new DurabilitySocketClient<TodoList['socket']>({
 *   url: (id) => `wss://example.com/todos/${id}`,
 * });
 * const conn = client.connect('personal');
 * const todos = await conn.rpc.list();
 * conn.on.created((todo) => render(todo));
 * conn.on.resync(() => reload());
 * ```
 */
export class DurabilitySocketClient<Socket extends AnyDurabilitySocket> {
  readonly #config: Required<DurabilitySocketClientConfig>;
  readonly #transforms: readonly SocketTransform[];

  constructor(
    config: DurabilitySocketClientConfig,
    transforms: readonly SocketTransform[] = []
  ) {
    this.#config = {
      url: config.url,
      timeoutMs: config.timeoutMs ?? 120_000,
      pingIntervalMs: config.pingIntervalMs ?? 30_000,
      webSocket: config.webSocket ?? defaultWebSocket(),
    };
    this.#transforms = transforms;
  }

  /** Returns a client that also applies `transform` around every call. */
  with(transform: SocketTransform): DurabilitySocketClient<Socket> {
    return new DurabilitySocketClient(this.#config, [
      ...this.#transforms,
      transform,
    ]);
  }

  connect(id: string): SocketConnection<Socket> {
    const connection = new Connection(this.#config, id, this.#transforms);

    // SAFETY: the get trap returns a method for every string key, so the
    // empty target is never read.
    const rpc = new Proxy({} as RpcMethods<InboundOf<Socket>>, {
      get: (_target, method) =>
        isString(method)
          ? (input?: unknown) => connection.call(method, input)
          : undefined,
    });

    // SAFETY: the get trap returns a subscriber for every string key, so the
    // empty target is never read.
    const on = new Proxy({} as EventHandlers<OutboundOf<Socket>>, {
      get: (_target, name) => {
        if (name === 'status') {
          return (handler: (status: SocketStatus) => void) =>
            connection.onStatus(handler);
        }

        if (name === 'resync') {
          return (handler: (info: SocketResync) => void) =>
            connection.onResync(handler);
        }

        return isString(name)
          ? (handler: (payload: unknown) => void) =>
              connection.onEvent(name, handler)
          : undefined;
      },
    });

    return {
      rpc,
      on,
      get status() {
        return connection.status;
      },
      close: () => connection.close(),
    };
  }
}

/** One call recorded by {@link logging}: its output if it resolved, or its error. */
export type SocketCallLog =
  | {
      method: string;
      input: unknown;
      output: unknown;
      durationMs: number;
    }
  | {
      method: string;
      input: unknown;
      error: unknown;
      durationMs: number;
    };

/** Logs every call's input, output or error, and duration. */
export const logging =
  (log: (entry: SocketCallLog) => void = console.log): SocketTransform =>
  async ({ method, input, next }) => {
    const startedAt = Date.now();

    try {
      const output = await next();
      log({ method, input, output, durationMs: Date.now() - startedAt });

      return output;
    } catch (error) {
      log({ method, input, error, durationMs: Date.now() - startedAt });
      throw error;
    }
  };

export {
  socketMessageMaps,
  type AnyDurabilitySocket,
  type InboundOf,
  type OutboundOf,
  type SocketInboundInput,
  type SocketInboundOutput,
  type SocketMessageMaps,
  type SocketOutboundPayload,
} from './protocol.js';

export {
  SocketClosedError,
  SocketConnectionLostError,
  SocketTimeoutError,
  SocketProtocolError,
  SocketRemoteError,
} from './client-errors.js';
