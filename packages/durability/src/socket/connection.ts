import { reportFailure } from '../shared/errors.ts';
import { isString } from '../shared/predicates.ts';
import {
  parseServerFrame,
  socketProtocolErrorCode,
  socketProtocolVersion,
  type SocketClientFrame,
  type SocketServerFrame,
} from './protocol.ts';
import { SharedTimer } from '../shared/timer.ts';
import { exponential, jitter } from '../utils.ts';
import {
  SocketClosedError,
  SocketConnectionLostError,
  SocketTimeoutError,
  SocketProtocolError,
  SocketRemoteError,
} from './client-errors.ts';

export type SocketStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'closed';

/** Wraps every `rpc` call; `next` forwards with the same or a replaced input. */
export type SocketTransform = (call: {
  method: string;
  input: unknown;
  next: (input?: unknown) => Promise<unknown>;
}) => Promise<unknown>;

/** The part of a `WebSocket` the client uses. */
type SocketClientWebSocket = Pick<
  WebSocket,
  'addEventListener' | 'close' | 'send'
>;

export type DurabilitySocketClientConfig = {
  /** Builds the WebSocket URL for one Durable Object. */
  url: (id: string) => string;
  /** Rejects unanswered calls after this long. Defaults to 2 minutes. */
  timeoutMs?: number;
  /** Interval between keep-alive pings; a silent connection is dropped after two. Defaults to 30 seconds. */
  pingIntervalMs?: number;
  /** WebSocket implementation. Defaults to the global `WebSocket`. */
  webSocket?: new (url: string) => SocketClientWebSocket;
};

export type SocketResync = { names: string[] };

type PendingCall = {
  method: string;
  text: string;
  sent: boolean;
  resolve: (output: unknown) => void;
  reject: (error: Error) => void;
  cancelTimeout: () => void;
};

const normalCloseCode = 1000;
const pingTimeoutCloseCode = 4000;
const initialRetryMs = 250;
const maxRetryMs = 60_000;

const pingText = JSON.stringify({ v: socketProtocolVersion, type: 'ping' });
const pongText = JSON.stringify({ v: socketProtocolVersion, type: 'pong' });

export class Connection {
  readonly #config: Required<DurabilitySocketClientConfig>;
  readonly #url: string;
  readonly #transforms: readonly SocketTransform[];
  readonly #pending = new Map<string, PendingCall>();
  readonly #handlers = new Map<string, Set<(payload: unknown) => void>>();
  readonly #statusHandlers = new Set<(status: SocketStatus) => void>();
  readonly #resyncHandlers = new Set<(info: SocketResync) => void>();
  readonly #subscribes = new Map<string, string[]>();
  #acknowledged = new Set<string>();

  #status: SocketStatus = 'disconnected';
  #socket: SocketClientWebSocket | null = null;
  #generation = 0;
  #nextId = 0;
  #lastSeq: number | null = null;
  #attempt = 0;
  // Every pending call holds a timeout, and nothing limits how many are pending.
  readonly #timer = new SharedTimer();
  #cancelRetry: (() => void) | null = null;
  #cancelPing: (() => void) | null = null;
  #lastReceivedAt = 0;

  constructor(
    config: Required<DurabilitySocketClientConfig>,
    id: string,
    transforms: readonly SocketTransform[]
  ) {
    this.#config = config;
    this.#url = config.url(id);
    this.#transforms = transforms;
  }

  get status(): SocketStatus {
    return this.#status;
  }

  call(method: string, input: unknown): Promise<unknown> {
    const run = (index: number, currentInput: unknown): Promise<unknown> => {
      const transform = this.#transforms[index];

      if (!transform) {
        return this.#send(method, currentInput);
      }

      return transform({
        method,
        input: currentInput,
        next: (nextInput = currentInput) => run(index + 1, nextInput),
      });
    };

    return run(0, input);
  }

  onEvent(name: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.#handlers.get(name);

    if (!handlers) {
      handlers = new Set();
      this.#handlers.set(name, handlers);
      this.#subscribe();
    }

    handlers.add(handler);

    return () => {
      handlers.delete(handler);

      if (handlers.size === 0 && this.#handlers.get(name) === handlers) {
        this.#handlers.delete(name);
        this.#subscribe();
      }
    };
  }

  onStatus(handler: (status: SocketStatus) => void): () => void {
    this.#statusHandlers.add(handler);
    handler(this.#status);

    return () => {
      this.#statusHandlers.delete(handler);
    };
  }

  onResync(handler: (info: SocketResync) => void): () => void {
    this.#resyncHandlers.add(handler);

    return () => {
      this.#resyncHandlers.delete(handler);
    };
  }

  close(): void {
    if (this.#status === 'closed') {
      return;
    }

    this.#setStatus('closed');
    this.#stopTimers();
    this.#generation += 1;

    for (const pending of this.#pending.values()) {
      pending.cancelTimeout();
      pending.reject(new SocketClosedError());
    }

    this.#pending.clear();
    this.#handlers.clear();
    this.#statusHandlers.clear();
    this.#resyncHandlers.clear();
    this.#socket?.close(normalCloseCode, 'Client closed');
    this.#socket = null;
  }

  #send(method: string, input: unknown): Promise<unknown> {
    if (this.#status === 'closed') {
      return Promise.reject(new SocketClosedError());
    }

    const id = String(++this.#nextId);

    const frame: SocketClientFrame = {
      v: socketProtocolVersion,
      type: 'call',
      id,
      method,
      input,
    };

    return new Promise((resolve, reject) => {
      const pending: PendingCall = {
        method,
        text: JSON.stringify(frame),
        sent: false,
        resolve,
        reject,
        cancelTimeout: this.#timer.schedule(
          () => {
            this.#pending.delete(id);
            reject(new SocketTimeoutError(method, this.#config.timeoutMs));
          },
          this.#config.timeoutMs
        ),
      };

      this.#pending.set(id, pending);
      this.#flush();
    });
  }

  #subscribe(): void {
    if (this.#status !== 'connected') {
      this.#connect();

      return;
    }

    const names = [...this.#handlers.keys()];

    const frame: Extract<SocketClientFrame, { type: 'subscribe' }> = {
      v: socketProtocolVersion,
      type: 'subscribe',
      id: `subscribe:${++this.#nextId}`,
      names,
    };

    if (this.#lastSeq !== null) {
      frame.since = this.#lastSeq;
    }

    this.#subscribes.set(frame.id, names);
    this.#socket?.send(JSON.stringify(frame));
  }

  /** Names whose subscribers start without history: new ones, or all when replay failed. */
  #subscribed(frame: Extract<SocketServerFrame, { type: 'subscribed' }>): void {
    this.#lastSeq = frame.seq;
    const names = this.#subscribes.get(frame.id) ?? [];
    this.#subscribes.delete(frame.id);

    const fresh = frame.replayed
      ? names.filter((name) => !this.#acknowledged.has(name))
      : names;

    this.#acknowledged = new Set(names);

    if (fresh.length === 0) {
      return;
    }

    for (const handler of this.#resyncHandlers) {
      this.#invoke(handler, { names: fresh }, 'resync');
    }
  }

  /** Sends unsent calls; opens the connection first when needed. */
  #flush(): void {
    if (this.#status !== 'connected' || !this.#socket) {
      this.#connect();

      return;
    }

    for (const pending of this.#pending.values()) {
      if (pending.sent) {
        continue;
      }

      pending.sent = true;
      this.#socket.send(pending.text);
    }
  }

  /** Opens a socket unless one is open, opening, or already scheduled by backoff. */
  #connect(): void {
    if (this.#status !== 'disconnected' || this.#cancelRetry !== null) {
      return;
    }

    this.#setStatus('connecting');
    const generation = ++this.#generation;
    const socket = new this.#config.webSocket(this.#url);
    this.#socket = socket;
    const current = () => generation === this.#generation;

    socket.addEventListener('open', () => {
      if (!current()) {
        return;
      }

      this.#attempt = 0;
      this.#lastReceivedAt = Date.now();
      this.#setStatus('connected');

      if (this.#handlers.size > 0) {
        this.#subscribe();
      }

      this.#flush();
      this.#startPing();
    });
    socket.addEventListener('message', (message) => {
      if (!current()) {
        return;
      }

      this.#receive(isString(message.data) ? message.data : '');
    });
    socket.addEventListener('close', (closed) => {
      if (!current()) {
        return;
      }

      this.#disconnected(closed.code);
    });
    socket.addEventListener('error', () => {
      if (current()) {
        socket.close();
      }
    });
  }

  #receive(text: string): void {
    this.#lastReceivedAt = Date.now();

    if (text === pongText) {
      return;
    }

    const frame = parseServerFrame(text);

    if (!frame) {
      this.#abandon(new SocketProtocolError('Received an invalid frame'));

      return;
    }

    switch (frame.type) {
      case 'event':
        this.#lastSeq = frame.seq;
        this.#dispatch(frame.name, frame.payload);

        return;
      case 'subscribed':
        this.#subscribed(frame);

        return;
      case 'result':
        this.#settle(frame, (pending) => pending.resolve(frame.output));

        return;
      case 'error':
        if (this.#subscribes.delete(frame.id)) {
          reportFailure('durability.socket.subscribe_failed', {}, frame.error);

          return;
        }

        this.#settle(frame, (pending) =>
          pending.reject(new SocketRemoteError(frame.error))
        );

        return;
    }
  }

  #settle(
    frame: Extract<SocketServerFrame, { id: string }>,
    settle: (pending: PendingCall) => void
  ): void {
    const pending = this.#pending.get(frame.id);

    if (!pending) {
      return;
    }

    this.#pending.delete(frame.id);
    pending.cancelTimeout();
    settle(pending);
  }

  #dispatch(name: string, payload: unknown): void {
    for (const handler of this.#handlers.get(name) ?? []) {
      this.#invoke(handler, payload, name);
    }
  }

  #invoke<Payload>(
    handler: (payload: Payload) => void,
    payload: Payload,
    name: string
  ): void {
    try {
      handler(payload);
    } catch (error) {
      reportFailure('durability.socket.handler_failed', { name }, error);
    }
  }

  #disconnected(code: number): void {
    this.#stopTimers();
    this.#socket = null;
    this.#subscribes.clear();

    for (const [id, pending] of this.#pending) {
      if (!pending.sent) {
        continue;
      }

      this.#pending.delete(id);
      pending.cancelTimeout();
      pending.reject(new SocketConnectionLostError(pending.method));
    }

    if (code === socketProtocolErrorCode) {
      this.#abandon(new SocketProtocolError('Server rejected the protocol'));

      return;
    }

    this.#setStatus('disconnected');
    this.#attempt += 1;
    this.#cancelRetry = this.#timer.schedule(
      () => {
        this.#cancelRetry = null;
        this.#connect();
      },
      jitter(exponential(this.#attempt, initialRetryMs, maxRetryMs))
    );
  }

  /** Stops reconnecting after a protocol failure, which a retry cannot fix. */
  #abandon(error: SocketProtocolError): void {
    reportFailure('durability.socket.protocol_error', {}, error);

    for (const pending of this.#pending.values()) {
      pending.cancelTimeout();
      pending.reject(error);
    }

    this.#pending.clear();
    this.close();
  }

  #startPing(): void {
    const interval = this.#config.pingIntervalMs;

    const ping = (): void => {
      // Scheduled before the socket is used, so a close that stops the timers
      // also stops the next ping.
      this.#cancelPing = this.#timer.schedule(ping, interval);

      if (Date.now() - this.#lastReceivedAt > interval * 2) {
        this.#socket?.close(pingTimeoutCloseCode, 'Keep-alive timeout');

        return;
      }

      this.#socket?.send(pingText);
    };

    this.#cancelPing = this.#timer.schedule(ping, interval);
  }

  #stopTimers(): void {
    if (this.#cancelPing !== null) {
      this.#cancelPing();
      this.#cancelPing = null;
    }

    if (this.#cancelRetry !== null) {
      this.#cancelRetry();
      this.#cancelRetry = null;
    }
  }

  #setStatus(status: SocketStatus): void {
    if (this.#status === status) {
      return;
    }

    this.#status = status;

    for (const handler of this.#statusHandlers) {
      this.#invoke(handler, status, 'status');
    }
  }
}
