import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { socketMessageMaps } from 'durability/client';
import {
  Context,
  Effect,
  Fiber,
  Logger,
  Predicate,
  References,
  Schedule,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  SocketClient,
  SocketClientError,
  SocketClosedReason,
  SocketConnectionLostReason,
  SocketProtocolReason,
  SocketTimeoutReason,
  type OutboundOf,
  type SocketCallLog,
  type SocketClientConfig,
  type SocketClientEvent,
  type SocketMessageMaps,
} from './client.js';

type TestSocket = {
  readonly [socketMessageMaps]: SocketMessageMaps<
    {
      readonly ping: {
        readonly input: StandardSchemaV1<void>;
        readonly handle: () => 'pong';
      };
      readonly double: {
        readonly input: StandardSchemaV1<string, number>;
        readonly handle: (n: number) => number;
      };
    },
    {
      readonly created: { readonly payload?: { readonly id: string } };
      readonly deleted: { readonly payload?: string };
      readonly 1: { readonly payload?: { readonly ok: boolean } };
    }
  >;
};

type Item = SocketClientEvent<OutboundOf<TestSocket>, 'created' | 'deleted'>;

const ClientFrame = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      v: Schema.Literal(1),
      type: Schema.Literal('call'),
      id: Schema.String,
      method: Schema.String,
      input: Schema.optionalKey(Schema.Unknown),
    }),
    Schema.Struct({
      v: Schema.Literal(1),
      type: Schema.Literal('subscribe'),
      id: Schema.String,
      names: Schema.Array(Schema.String),
      since: Schema.optionalKey(Schema.Int),
    }),
    Schema.Struct({ v: Schema.Literal(1), type: Schema.Literal('ping') }),
  ])
);

const decodeClientFrame = Schema.decodeUnknownSync(ClientFrame);

type MockEvent = { readonly data?: unknown; readonly code?: number };

type MockServerFrame =
  | { readonly type: 'result'; readonly id: string; readonly output?: unknown }
  | {
      readonly type: 'error';
      readonly id: string;
      readonly error: { readonly name: string; readonly message: string };
    }
  | {
      readonly type: 'subscribed';
      readonly id: string;
      readonly seq: number;
      readonly replayed: boolean;
    }
  | {
      readonly type: 'event';
      readonly seq: number;
      readonly name: string;
      readonly payload?: unknown;
    };

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  closedWith:
    | { readonly code: number | undefined; readonly reason: string | undefined }
    | undefined;
  readonly #listeners = new Map<string, Set<(event: MockEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    const fn = (event: MockEvent) => {
      // SAFETY: the client reads only `data` and `code` from the events this mock emits.
      const dispatched = event as Event;

      if (Predicate.isFunction(listener)) {
        listener(dispatched);
      } else {
        listener.handleEvent(dispatched);
      }
    };

    const set = this.#listeners.get(type) ?? new Set();
    set.add(fn);
    this.#listeners.set(type, set);
  }

  /** Number of upcoming `send` calls that throw, as a closing Workers socket does. */
  static failingSends = 0;

  send(data: string): void {
    if (MockWebSocket.failingSends > 0) {
      MockWebSocket.failingSends -= 1;

      throw new TypeError('WebSocket is not open');
    }

    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closedWith !== undefined) {
      return;
    }

    this.closedWith = { code, reason };
    this.emit('close', { code: code ?? 1005 });
  }

  emit(type: string, event: MockEvent = {}): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  open(): void {
    this.emit('open');
  }

  /** The server side drops the connection. */
  drop(code = 1006): void {
    this.emit('close', { code });
  }

  receiveText(data: MessageEvent['data']): void {
    this.emit('message', { data });
  }

  receive(frame: MockServerFrame): void {
    this.receiveText(JSON.stringify({ v: 1, ...frame }));
  }

  result<Output>(id: string, output: Output): void {
    this.receive({ type: 'result', id, output });
  }

  error(id: string, name: string, message: string): void {
    this.receive({ type: 'error', id, error: { name, message } });
  }

  subscribed(id: string, seq: number, replayed: boolean): void {
    this.receive({ type: 'subscribed', id, seq, replayed });
  }

  event<Payload>(seq: number, name: string, payload: Payload): void {
    this.receive({ type: 'event', seq, name, payload });
  }

  frames() {
    return this.sent.map((text) => decodeClientFrame(text));
  }

  calls() {
    return this.frames().filter((frame) => frame.type === 'call');
  }

  subscribes() {
    return this.frames().filter((frame) => frame.type === 'subscribe');
  }

  pings(): number {
    return this.frames().filter((frame) => frame.type === 'ping').length;
  }

  call(index: number) {
    const frame = this.calls()[index];

    if (frame?.type !== 'call') {
      throw new Error(`No call frame at ${index}`);
    }

    return frame;
  }

  subscribe(index: number) {
    const frame = this.subscribes()[index];

    if (frame?.type !== 'subscribe') {
      throw new Error(`No subscribe frame at ${index}`);
    }

    return frame;
  }
}

const latest = (): MockWebSocket => {
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];

  if (ws === undefined) {
    throw new Error('No WebSocket was created');
  }

  return ws;
};

const makeClient = (config: Partial<SocketClientConfig> = {}) =>
  SocketClient.make<TestSocket>({
    url: (id) => `wss://example.test/rooms/${id}`,
    webSocket: MockWebSocket,
    ...config,
  });

/** Lets forked fibers run until they suspend. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 10; i++) {
    yield* Effect.yieldNow;
  }
});

const run = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
  loggers: ReadonlyArray<Logger.Logger<unknown, unknown>> = []
): Promise<A> => {
  MockWebSocket.instances = [];
  MockWebSocket.failingSends = 0;

  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide([TestClock.layer(), Logger.layer(loggers)])
    )
  );
};

const collect = <A>(stream: Stream.Stream<A>) =>
  Effect.forkChild(Stream.runCollect(stream));

describe('SocketClient (@durability/effect/client)', () => {
  it('runs typed calls, maps remote errors to the Remote reason, and closes the socket with the Scope', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('alpha');
        const ping = yield* Effect.forkChild(conn.rpc.ping());
        const double = yield* Effect.forkChild(conn.rpc.double('21'));

        const bad = yield* Effect.forkChild(
          conn.rpc
            .double('bad')
            .pipe(
              Effect.catchReason('SocketClientError', 'Remote', (reason) =>
                Effect.succeed(`${reason.remoteName}: ${reason.detail}`)
              )
            )
        );

        yield* settle;
        const ws = latest();
        expect(ws.url).toBe('wss://example.test/rooms/alpha');
        expect(ws.sent).toEqual([]);
        ws.open();

        expect(ws.sent[0]).toBe(
          '{"v":1,"type":"call","id":"1","method":"ping"}'
        );
        expect(ws.calls().map((call) => [call.method, call.input])).toEqual([
          ['ping', undefined],
          ['double', '21'],
          ['double', 'bad'],
        ]);

        ws.result(ws.call(0).id, 'pong');
        ws.result(ws.call(1).id, 42);
        ws.error(ws.call(2).id, 'BadInput', 'not a number');

        return {
          ws,
          ping: yield* Fiber.join(ping),
          double: yield* Fiber.join(double),
          bad: yield* Fiber.join(bad),
        };
      })
    );

    expect(result.ping).toBe('pong');
    expect(result.double).toBe(42);
    expect(result.bad).toBe('BadInput: not a number');
    expect(result.ws.closedWith).toEqual({
      code: 1000,
      reason: 'Client closed',
    });
  });

  it('fails calls after close with the Closed reason and ends statusChanges', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('closing');
        const statuses = yield* collect(conn.statusChanges);
        const queued = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;
        latest().open();
        yield* conn.close;

        return {
          statuses: yield* Fiber.join(statuses),
          queued: yield* Fiber.join(queued),
          after: yield* Effect.flip(conn.rpc.ping()),
          status: yield* conn.status,
          afterClose: yield* Stream.runCollect(conn.statusChanges),
        };
      })
    );

    expect(result.statuses).toEqual([
      'disconnected',
      'connecting',
      'connected',
      'closed',
    ]);
    expect(result.queued.reason).toBeInstanceOf(SocketClosedReason);
    expect(result.after.reason).toBeInstanceOf(SocketClosedReason);
    expect(result.after.message).toBe('Socket connection was closed');
    expect(result.status).toBe('closed');
    expect(result.afterClose).toEqual(['closed']);
  });

  it('times out unanswered calls on the TestClock and ignores late results', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient({ timeout: '1 second' }).connect('slow');
        const fiber = yield* Effect.forkChild(conn.rpc.double('1'));
        yield* settle;
        const ws = latest();
        ws.open();
        yield* TestClock.adjust('999 millis');
        const pendingAt999 = fiber.pollUnsafe();
        yield* TestClock.adjust('1 millis');
        const timedOut = yield* Effect.flip(Fiber.join(fiber));
        ws.result(ws.call(0).id, 2);
        const next = yield* Effect.forkChild(conn.rpc.double('2'));
        yield* settle;
        ws.result(ws.call(1).id, 4);

        return { pendingAt999, timedOut, next: yield* Fiber.join(next) };
      })
    );

    expect(result.pendingAt999).toBeUndefined();
    expect(result.timedOut.reason).toBeInstanceOf(SocketTimeoutReason);
    expect(result.timedOut.message).toBe('"double" timed out after 1000ms');
    expect(result.next).toBe(4);
  });

  it('sends keep-alive pings and closes a silent connection with 4000', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient({ pingInterval: '1 second' }).connect(
          'keep-alive'
        );

        const inFlight = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;
        const ws = latest();
        ws.open();
        yield* settle;
        yield* TestClock.adjust('1 second');
        const afterOne = ws.pings();
        yield* TestClock.adjust('500 millis');
        ws.receiveText('{"v":1,"type":"pong"}');
        yield* TestClock.adjust('500 millis');
        yield* TestClock.adjust('1 second');
        const beforeTimeout = { pings: ws.pings(), closed: ws.closedWith };
        yield* TestClock.adjust('1 second');

        return {
          afterOne,
          beforeTimeout,
          closedWith: ws.closedWith,
          pings: ws.pings(),
          status: yield* conn.status,
          inFlight: yield* Fiber.join(inFlight),
        };
      })
    );

    expect(result.afterOne).toBe(1);
    expect(result.beforeTimeout).toEqual({ pings: 3, closed: undefined });
    expect(result.closedWith).toEqual({
      code: 4000,
      reason: 'Keep-alive timeout',
    });
    expect(result.pings).toBe(3);
    expect(result.status).toBe('disconnected');
    expect(result.inFlight.reason).toBeInstanceOf(SocketConnectionLostReason);
    expect(result.inFlight.message).toBe(
      'Connection lost while "ping" was in flight'
    );
  });

  it('reconnects with jittered exponential backoff, restarts it after an open, and flushes queued calls', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('backoff');
        const counts: Array<number> = [];
        const count = () => counts.push(MockWebSocket.instances.length);
        const first = yield* Effect.forkChild(conn.rpc.double('1'));
        yield* settle;
        latest().open();
        latest().drop();
        const lost = yield* Effect.flip(Fiber.join(first));
        const queued = yield* Effect.forkChild(conn.rpc.double('2'));
        yield* settle;
        count();
        yield* TestClock.adjust('199 millis');
        count();
        yield* TestClock.adjust('101 millis');
        count();
        latest().drop();
        yield* settle;
        yield* TestClock.adjust('399 millis');
        count();
        yield* TestClock.adjust('201 millis');
        count();
        const ws = latest();
        ws.open();
        const flushed = ws.calls().map((call) => call.input);
        ws.result(ws.call(0).id, 4);
        const output = yield* Fiber.join(queued);
        ws.drop();
        yield* settle;
        yield* TestClock.adjust('199 millis');
        count();
        yield* TestClock.adjust('101 millis');
        count();

        return { lost, counts, flushed, output };
      })
    );

    expect(result.lost.reason).toBeInstanceOf(SocketConnectionLostReason);
    expect(result.counts).toEqual([1, 1, 2, 2, 3, 3, 4]);
    expect(result.flushed).toEqual(['2']);
    expect(result.output).toBe(4);
  });

  it('closes the connection and fails queued calls when a finite reconnectSchedule ends', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient({
          reconnectSchedule: Schedule.recurs(2),
        }).connect('finite');

        const statuses = yield* collect(conn.statusChanges);
        const queued = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;

        for (let attempt = 0; attempt < 3; attempt++) {
          latest().drop();
          yield* settle;
        }

        return {
          sockets: MockWebSocket.instances.length,
          queued: yield* Fiber.join(queued),
          statuses: yield* Fiber.join(statuses),
        };
      })
    );

    expect(result.sockets).toBe(3);
    expect(result.queued.reason).toBeInstanceOf(SocketClosedReason);
    expect(result.queued.message).toBe(
      'Socket connection was closed after the reconnect schedule ended'
    );
    expect(result.statuses).toEqual([
      'disconnected',
      'connecting',
      'disconnected',
      'connecting',
      'disconnected',
      'connecting',
      'disconnected',
      'closed',
    ]);
  });

  it('closes the connection scope when a reconnectSchedule of recurs(0) ends', async () => {
    const isClosed = (scope: Scope.State.Open['finalizerKey']) =>
      Predicate.hasProperty(scope, 'state') &&
      Predicate.hasProperty(scope.state, 'exit');

    const result = await run(
      Effect.gen(function* () {
        const parent = yield* Scope.make();

        const conn = yield* makeClient({
          reconnectSchedule: Schedule.recurs(0),
        })
          .connect('recurs-zero')
          .pipe(Scope.provide(parent));

        const queued = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;
        const state = parent.state;

        const connScope =
          'finalizerKey' in state ? state.finalizerKey : undefined;

        const before = isClosed(connScope);
        latest().drop();
        yield* settle;

        return {
          before,
          after: isClosed(connScope),
          parentHasFinalizers: 'finalizerKey' in parent.state,
          status: yield* conn.status,
          queued: yield* Fiber.join(queued),
        };
      })
    );

    expect(result.before).toBe(false);
    expect(result.after).toBe(true);
    expect(result.parentHasFinalizers).toBe(false);
    expect(result.status).toBe('closed');
    expect(result.queued.message).toBe(
      'Socket connection was closed after the reconnect schedule ended'
    );
  });

  it('keeps a call pending and resends it after a reconnect when send throws', async () => {
    const logs: Array<{ readonly level: string; readonly message: unknown }> =
      [];

    const capture = Logger.make((options) => {
      logs.push({ level: options.logLevel, message: options.message });
    });

    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('send-throws');
        const fiber = yield* Effect.forkChild(conn.rpc.double('1'));
        yield* settle;
        const ws1 = latest();
        MockWebSocket.failingSends = 1;
        ws1.open();
        yield* settle;
        const statusAfterThrow = yield* conn.status;
        yield* TestClock.adjust('1 second');
        const ws2 = latest();
        ws2.open();
        ws2.result(ws2.call(0).id, 2);

        return {
          closedWith: ws1.closedWith,
          statusAfterThrow,
          sockets: MockWebSocket.instances.length,
          output: yield* Fiber.join(fiber),
        };
      }),
      [capture]
    );

    expect(result.closedWith).toEqual({ code: undefined, reason: undefined });
    expect(result.statusAfterThrow).toBe('disconnected');
    expect(result.sockets).toBe(2);
    expect(result.output).toBe(2);
    expect(logs).toContainEqual({
      level: 'Warn',
      message: [
        'Could not send a WebSocket frame',
        new TypeError('WebSocket is not open'),
      ],
    });
  });

  it('keeps an interrupted queued call off the wire', async () => {
    const sent = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('interrupt-queued');
        const fiber = yield* Effect.forkChild(conn.rpc.ping());
        yield* settle;
        yield* Fiber.interrupt(fiber);
        const ws = latest();
        ws.open();

        return ws.sent;
      })
    );

    expect(sent).toEqual([]);
  });

  it('stops waiting for an interrupted in-flight call and ignores its late result', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('interrupt-in-flight');
        const fiber = yield* Effect.forkChild(conn.rpc.double('1'));
        yield* settle;
        const ws = latest();
        ws.open();
        yield* Fiber.interrupt(fiber);
        ws.result(ws.call(0).id, 2);
        ws.drop();
        yield* settle;
        yield* TestClock.adjust('1 second');
        const next = yield* Effect.forkChild(conn.rpc.double('2'));
        yield* settle;
        const reconnected = latest();
        reconnected.open();
        reconnected.result(reconnected.call(0).id, 4);

        return {
          resent: reconnected.calls().map((call) => call.input),
          next: yield* Fiber.join(next),
        };
      })
    );

    expect(result.resent).toEqual(['2']);
    expect(result.next).toBe(4);
  });

  it('abandons the connection without reconnecting when the server closes with 4002', async () => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('rejected');
        const statuses = yield* collect(conn.statusChanges);
        const inFlight = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;
        latest().open();
        latest().drop(4002);

        const queuedWhileConnecting = yield* makeClient()
          .connect('rejected-early')
          .pipe(
            Effect.flatMap((early) =>
              Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                  Effect.flip(early.rpc.ping())
                );

                yield* settle;
                latest().drop(4002);

                return yield* Fiber.join(fiber);
              })
            )
          );

        yield* TestClock.adjust('10 minutes');

        return {
          inFlight: yield* Fiber.join(inFlight),
          queuedWhileConnecting,
          statuses: yield* Fiber.join(statuses),
          sockets: MockWebSocket.instances.length,
        };
      })
    );

    expect(result.inFlight.reason).toBeInstanceOf(SocketConnectionLostReason);
    expect(result.queuedWhileConnecting.reason).toBeInstanceOf(
      SocketProtocolReason
    );
    expect(result.queuedWhileConnecting.message).toBe(
      'Server rejected the protocol'
    );
    expect(result.statuses).toEqual([
      'disconnected',
      'connecting',
      'connected',
      'closed',
    ]);
    expect(result.sockets).toBe(2);
  });

  it.each([
    ['malformed JSON', 'not json'],
    ['an unknown protocol version', '{"v":2,"type":"result","id":"1"}'],
    ['a fractional seq', '{"v":1,"type":"event","seq":1.5,"name":"created"}'],
    [
      'an unsafe seq',
      `{"v":1,"type":"event","seq":${2 ** 53},"name":"created"}`,
    ],
    ['an oversized frame', 'x'.repeat(1024 * 1024 + 1)],
    ['binary data', new ArrayBuffer(4)],
  ])('abandons the connection on %s', async (_label, data) => {
    const result = await run(
      Effect.gen(function* () {
        const conn = yield* makeClient().connect('invalid');
        const inFlight = yield* Effect.forkChild(Effect.flip(conn.rpc.ping()));
        yield* settle;
        const ws = latest();
        ws.open();
        ws.receiveText(data);
        yield* TestClock.adjust('10 minutes');

        return {
          inFlight: yield* Fiber.join(inFlight),
          closedWith: ws.closedWith,
          status: yield* conn.status,
          sockets: MockWebSocket.instances.length,
        };
      })
    );

    expect(result.inFlight.reason).toBeInstanceOf(SocketProtocolReason);
    expect(result.inFlight.message).toBe('Received an invalid frame');
    expect(result.closedWith).toEqual({ code: 1000, reason: 'Client closed' });
    expect(result.status).toBe('closed');
    expect(result.sockets).toBe(1);
  });

  it('fails only the call whose input cannot be sent as a frame', async () => {
    interface CircularInput {
      self?: CircularInput;
    }

    const circular: CircularInput = {};
    circular.self = circular;

    const badInputs = new Map<string, bigint | CircularInput | string>([
      ['bigint', 10n],
      ['circular', circular],
      ['huge', 'x'.repeat(1024 * 1024)],
    ]);

    const client = makeClient().with((call) =>
      call.next(
        Predicate.isString(call.input)
          ? (badInputs.get(call.input) ?? call.input)
          : call.input
      )
    );

    const result = await run(
      Effect.gen(function* () {
        const conn = yield* client.connect('encode');
        const ok = yield* Effect.forkChild(conn.rpc.double('21'));
        yield* settle;
        const ws = latest();
        ws.open();

        const failures = yield* Effect.forEach(
          ['bigint', 'circular', 'huge'],
          (input) => Effect.flip(conn.rpc.double(input)),
          { concurrency: 1 }
        );

        ws.result(ws.call(0).id, 42);

        return {
          failures: failures.map((err) => ({
            isProtocol: err.reason instanceof SocketProtocolReason,
            method: err.method,
          })),
          ok: yield* Fiber.join(ok),
          sentCalls: ws.calls().length,
          status: yield* conn.status,
        };
      })
    );

    expect(result.failures).toEqual([
      { isProtocol: true, method: 'double' },
      { isProtocol: true, method: 'double' },
      { isProtocol: true, method: 'double' },
    ]);
    expect(result.ok).toBe(42);
    expect(result.sentCalls).toBe(1);
    expect(result.status).toBe('connected');
  });

  describe('events', () => {
    it('batches names into one subscribe frame and streams Resync and events in wire order', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('batched');

          const events = yield* collect(
            conn.events('created', 'deleted', 'created')
          );

          yield* settle;
          const ws = latest();
          ws.open();
          const sub = ws.subscribe(0);
          ws.subscribed(sub.id, 10, false);
          ws.event(11, 'created', { id: 'todo-1' });
          ws.event(12, 'deleted', 'todo-1');
          ws.event(13, 'other', null);
          yield* conn.close;

          return {
            sub,
            subscribes: ws.subscribes().length,
            events: yield* Fiber.join(events),
          };
        })
      );

      expect(result.sub.names).toEqual(['created', 'deleted']);
      expect(result.sub.since).toBeUndefined();
      expect(result.subscribes).toBe(1);
      expect(result.events).toEqual([
        { _tag: 'Resync', names: ['created', 'deleted'] },
        { _tag: 'Event', name: 'created', payload: { id: 'todo-1' } },
        { _tag: 'Event', name: 'deleted', payload: 'todo-1' },
      ]);
    });

    it('sends a late subscriber of a subscribed name an immediate Resync without a new frame', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('late');
          const first = yield* collect(conn.events('created'));
          yield* settle;
          const ws = latest();
          ws.open();
          ws.subscribed(ws.subscribe(0).id, 1, false);
          const late = yield* collect(conn.events('created'));
          yield* settle;
          ws.event(2, 'created', { id: 'a' });
          yield* conn.close;

          return {
            subscribes: ws.subscribes().length,
            first: yield* Fiber.join(first),
            late: yield* Fiber.join(late),
          };
        })
      );

      const expected: Array<Item> = [
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Event', name: 'created', payload: { id: 'a' } },
      ];

      expect(result.subscribes).toBe(1);
      expect(result.first).toEqual(expected);
      expect(result.late).toEqual(expected);
    });

    it.each([
      [true, [{ _tag: 'Resync', names: ['created'] }]],
      [
        false,
        [
          { _tag: 'Resync', names: ['created'] },
          { _tag: 'Resync', names: ['created'] },
        ],
      ],
    ])(
      'resubscribes from the last seq after a reconnect (replayed: %s)',
      async (replayed, firstItems) => {
        const result = await run(
          Effect.gen(function* () {
            const conn = yield* makeClient().connect('reconnect');
            const first = yield* collect(conn.events('created'));
            yield* settle;
            const ws1 = latest();
            ws1.open();
            ws1.subscribed(ws1.subscribe(0).id, 1, false);
            ws1.event(2, 'created', { id: 'a' });
            ws1.drop();
            yield* settle;
            const late = yield* collect(conn.events('created'));
            yield* settle;
            yield* TestClock.adjust('1 second');
            const ws2 = latest();
            ws2.open();
            const sub = ws2.subscribe(0);
            ws2.subscribed(sub.id, 5, replayed);
            yield* conn.close;

            return {
              sub,
              first: yield* Fiber.join(first),
              late: yield* Fiber.join(late),
            };
          })
        );

        expect(result.sub.names).toEqual(['created']);
        expect(result.sub.since).toBe(2);
        expect(result.first).toEqual([
          ...firstItems.slice(0, 1),
          { _tag: 'Event', name: 'created', payload: { id: 'a' } },
          ...firstItems.slice(1),
        ]);
        expect(result.late).toEqual([{ _tag: 'Resync', names: ['created'] }]);
      }
    );

    it('reconnects without a subscribe frame when no stream is active, then resyncs a new stream', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('empty-reconnect');

          const first = yield* collect(
            conn.events('created', 'deleted').pipe(Stream.take(1))
          );

          yield* settle;
          const ws1 = latest();
          ws1.open();
          ws1.subscribed(ws1.subscribe(0).id, 1, false);
          const firstItems = yield* Fiber.join(first);
          const unsubscribe = ws1.subscribe(1);
          ws1.subscribed(unsubscribe.id, 2, true);
          ws1.drop();
          yield* settle;
          yield* TestClock.adjust('1 second');
          const ws2 = latest();
          ws2.open();
          const sentOnOpen = [...ws2.sent];
          const next = yield* collect(conn.events('created', 'deleted'));
          yield* settle;
          const sub = ws2.subscribe(0);
          ws2.subscribed(sub.id, 3, true);
          yield* conn.close;

          return {
            firstItems,
            unsubscribe,
            sentOnOpen,
            sub,
            next: yield* Fiber.join(next),
          };
        })
      );

      expect(result.firstItems).toEqual([
        { _tag: 'Resync', names: ['created', 'deleted'] },
      ]);
      expect(result.unsubscribe.names).toEqual([]);
      expect(result.sentOnOpen).toEqual([]);
      expect(result.sub).toMatchObject({
        names: ['created', 'deleted'],
        since: 2,
      });
      expect(result.next).toEqual([
        { _tag: 'Resync', names: ['created', 'deleted'] },
      ]);
    });

    it('waits for the last pipelined subscribe before resyncing a replacement stream', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('pipelined');
          const seen: Array<Item> = [];
          const replaced = yield* collect(conn.events('created'));
          yield* settle;
          const ws = latest();
          ws.open();
          yield* Fiber.interrupt(replaced);

          const replacement = yield* Effect.forkChild(
            Stream.runForEach(conn.events('created'), (item) =>
              Effect.sync(() => {
                seen.push(item);
              })
            )
          );

          yield* settle;
          const [f1, f2, f3] = [0, 1, 2].map((i) => ws.subscribe(i));
          const counts: Array<number> = [];
          ws.subscribed(f1?.id ?? '', 1, false);
          yield* settle;
          counts.push(seen.length);
          ws.subscribed(f2?.id ?? '', 2, true);
          yield* settle;
          counts.push(seen.length);
          ws.subscribed(f3?.id ?? '', 3, true);
          yield* settle;
          yield* Fiber.interrupt(replacement);

          return {
            names: [f1, f2, f3].map((frame) => frame?.names),
            counts,
            seen,
          };
        })
      );

      expect(result.names).toEqual([['created'], [], ['created']]);
      expect(result.counts).toEqual([0, 0]);
      expect(result.seen).toEqual([{ _tag: 'Resync', names: ['created'] }]);
    });

    it('delivers a replayed event that arrives before its subscribed frame ahead of the Resync', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('replayed-first');
          const events = yield* collect(conn.events('created'));
          yield* settle;
          const ws = latest();
          ws.open();
          ws.event(3, 'created', { id: 'replayed' });
          ws.subscribed(ws.subscribe(0).id, 3, true);
          yield* conn.close;

          return yield* Fiber.join(events);
        })
      );

      expect(result).toEqual([
        { _tag: 'Event', name: 'created', payload: { id: 'replayed' } },
        { _tag: 'Resync', names: ['created'] },
      ]);
    });

    it('emits numeric event names as numbers', async () => {
      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('numeric');
          const events = yield* collect(conn.events(1));
          yield* settle;
          const ws = latest();
          ws.open();
          const sub = ws.subscribe(0);
          ws.subscribed(sub.id, 1, false);
          ws.event(2, '1', { ok: true });
          yield* conn.close;

          return { names: sub.names, events: yield* Fiber.join(events) };
        })
      );

      expect(result.names).toEqual(['1']);
      expect(result.events).toStrictEqual([
        { _tag: 'Resync', names: ['1'] },
        { _tag: 'Event', name: 1, payload: { ok: true } },
      ]);
    });

    it('logs a rejected subscription and keeps the connection open', async () => {
      const logs: Array<{ readonly level: string; readonly message: unknown }> =
        [];

      const capture = Logger.make((options) => {
        logs.push({ level: options.logLevel, message: options.message });
      });

      const result = await run(
        Effect.gen(function* () {
          const conn = yield* makeClient().connect('rejected-sub');
          const events = yield* collect(conn.events('created'));
          yield* settle;
          const ws = latest();
          ws.open();
          ws.error(ws.subscribe(0).id, 'Forbidden', 'nope');
          yield* settle;
          const status = yield* conn.status;
          yield* conn.close;

          return { status, events: yield* Fiber.join(events) };
        }),
        [capture]
      );

      expect(result).toEqual({ status: 'connected', events: [] });
      expect(logs).toContainEqual({
        level: 'Warn',
        message: [
          'The server rejected an event subscription',
          { name: 'Forbidden', message: 'nope' },
        ],
      });
    });
  });

  describe('middleware', () => {
    class Tenant extends Context.Service<Tenant, { readonly id: string }>()(
      '@durability/effect/client.test/Tenant'
    ) {}

    class Rejected extends Schema.TaggedError<Rejected>()('Rejected', {
      method: Schema.String,
      remote: Schema.String,
    }) {}

    it('composes Effect middleware with services, input and output transforms, and a typed error channel', async () => {
      const order: Array<string> = [];

      const client = makeClient()
        .with((call) =>
          Effect.gen(function* () {
            const tenant = yield* Tenant;
            order.push(`inner:${call.method}`);

            return yield* call.next(`${tenant.id}:${String(call.input)}`);
          })
        )
        .with((call) => {
          order.push(`outer:${call.method}`);

          return call.next().pipe(
            Effect.map((output) =>
              Predicate.isNumber(output) ? output + 1 : output
            ),
            Effect.catchTag('SocketClientError', (err) =>
              Effect.fail(
                new Rejected({ method: err.method, remote: err.reason.message })
              )
            )
          );
        });

      const result = await run(
        Effect.gen(function* () {
          const conn = yield* client.connect('middleware');
          const ok = yield* Effect.forkChild(conn.rpc.double('21'));

          const bad = yield* Effect.forkChild(
            Effect.flip(conn.rpc.double('x'))
          );

          yield* settle;
          const ws = latest();
          ws.open();
          ws.result(ws.call(0).id, 42);
          ws.error(ws.call(1).id, 'BadInput', 'not a number');

          return {
            inputs: ws.calls().map((call) => call.input),
            ok: yield* Fiber.join(ok),
            bad: yield* Fiber.join(bad),
          };
        }).pipe(Effect.provideService(Tenant, { id: 't1' }))
      );

      expect(order).toEqual([
        'outer:double',
        'inner:double',
        'outer:double',
        'inner:double',
      ]);
      expect(result.inputs).toEqual(['t1:21', 't1:x']);
      expect(result.ok).toBe(43);
      expect(result.bad).toBeInstanceOf(Rejected);
      expect(result.bad).toMatchObject({
        method: 'double',
        remote: 'not a number',
      });

      type Conn = Effect.Success<ReturnType<typeof client.connect>>;

      expectTypeOf<Conn['rpc']['double']>().toEqualTypeOf<
        (input: string) => Effect.Effect<number, Rejected, Tenant>
      >();
    });

    it('logs each call with its duration from the Clock through SocketClient.logging', async () => {
      const entries: Array<SocketCallLog> = [];

      const client = makeClient().with(
        SocketClient.logging((entry) =>
          Effect.sync(() => {
            entries.push(entry);
          })
        )
      );

      await run(
        Effect.gen(function* () {
          const conn = yield* client.connect('logging');
          const ok = yield* Effect.forkChild(conn.rpc.double('21'));
          yield* settle;
          const ws = latest();
          ws.open();
          yield* TestClock.adjust('250 millis');
          ws.result(ws.call(0).id, 42);
          yield* Fiber.join(ok);

          const bad = yield* Effect.forkChild(
            Effect.flip(conn.rpc.double('x'))
          );

          yield* settle;
          yield* TestClock.adjust('100 millis');
          ws.error(ws.call(1).id, 'BadInput', 'not a number');
          yield* Fiber.join(bad);
        })
      );

      expect(entries).toMatchObject([
        {
          ok: true,
          method: 'double',
          input: '21',
          output: 42,
          durationMs: 250,
        },
        {
          ok: false,
          method: 'double',
          input: 'x',
          error: { _tag: 'SocketClientError', method: 'double' },
          durationMs: 100,
        },
      ]);
    });

    it('logs through the Effect logger by default', async () => {
      const levels: Array<string> = [];

      const capture = Logger.make((options) => {
        levels.push(options.logLevel);
      });

      const client = makeClient().with(SocketClient.logging());

      await run(
        Effect.gen(function* () {
          const conn = yield* client.connect('default-logging');
          const ok = yield* Effect.forkChild(conn.rpc.double('21'));

          const bad = yield* Effect.forkChild(
            Effect.flip(conn.rpc.double('x'))
          );

          yield* settle;
          const ws = latest();
          ws.open();
          ws.result(ws.call(0).id, 42);
          ws.error(ws.call(1).id, 'BadInput', 'not a number');
          yield* Fiber.join(ok);
          yield* Fiber.join(bad);
        }).pipe(Effect.provideService(References.MinimumLogLevel, 'Debug')),
        [capture]
      );

      expect(levels).toEqual(['Debug', 'Error']);
    });
  });

  describe('logging after an error-mapping middleware', () => {
    class Mapped extends Schema.TaggedError<Mapped>()('Mapped', {
      detail: Schema.String,
    }) {}

    it('infers the mapped error and logs it with SocketClient.logging()', async () => {
      const messages: Array<unknown> = [];

      const capture = Logger.make((options) => {
        messages.push(options.message);
      });

      const client = makeClient()
        .with((call) =>
          call
            .next()
            .pipe(
              Effect.catchTag('SocketClientError', (err) =>
                Effect.fail(new Mapped({ detail: err.message }))
              )
            )
        )
        .with(SocketClient.logging());

      const failure = await run(
        Effect.gen(function* () {
          const conn = yield* client.connect('mapped-logging');

          const bad = yield* Effect.forkChild(
            Effect.flip(conn.rpc.double('x'))
          );

          yield* settle;
          const ws = latest();
          ws.open();
          ws.error(ws.call(0).id, 'BadInput', 'not a number');

          return yield* Fiber.join(bad);
        }),
        [capture]
      );

      type Conn = Effect.Success<ReturnType<typeof client.connect>>;

      expectTypeOf<Conn['rpc']['double']>().toEqualTypeOf<
        (input: string) => Effect.Effect<number, Mapped>
      >();
      expect(failure).toBeInstanceOf(Mapped);
      expect(messages).toEqual([
        [
          'Socket call failed',
          expect.objectContaining({
            ok: false,
            method: 'double',
            error: failure,
          }),
        ],
      ]);
    });
  });

  describe('config', () => {
    it.each<Partial<SocketClientConfig>>([
      { timeout: 0 },
      { timeout: -1 },
      { timeout: Number.NaN },
      { timeout: Number.POSITIVE_INFINITY },
      { pingInterval: '0 millis' },
    ])('rejects %o', (overrides) => {
      expect(() => makeClient(overrides)).toThrow(RangeError);
    });

    it('reads each config property once', () => {
      const reads: Array<string> = [];

      class GetterConfig {
        get url(): (id: string) => string {
          reads.push('url');

          return (id) => id;
        }

        get webSocket(): typeof MockWebSocket {
          reads.push('webSocket');

          return MockWebSocket;
        }

        get timeout(): '5 seconds' {
          reads.push('timeout');

          return '5 seconds';
        }
      }

      const client = SocketClient.make<TestSocket>(new GetterConfig());

      expect(client).toBeDefined();
      expect([...reads].sort()).toEqual(['timeout', 'url', 'webSocket']);
    });
  });

  it('infers RPC inputs, outputs, and event item types', () => {
    type Conn = Effect.Success<
      ReturnType<ReturnType<typeof makeClient>['connect']>
    >;

    expectTypeOf<Conn['rpc']['ping']>().toEqualTypeOf<
      () => Effect.Effect<'pong', SocketClientError>
    >();
    expectTypeOf<Conn['rpc']['double']>().toEqualTypeOf<
      (input: string) => Effect.Effect<number, SocketClientError>
    >();
    expectTypeOf<Item>().toEqualTypeOf<
      | {
          readonly _tag: 'Event';
          readonly name: 'created';
          readonly payload: { readonly id: string };
        }
      | {
          readonly _tag: 'Event';
          readonly name: 'deleted';
          readonly payload: string;
        }
      | {
          readonly _tag: 'Resync';
          readonly names: ReadonlyArray<'created' | 'deleted'>;
        }
    >();
  });

  it('keeps client sources and built bundles free of runtime durability and server imports', async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const read = (path: string) => readFile(resolve(dir, path), 'utf8');

    const [clientSource, socketClientSource, ...dist] = await Promise.all([
      read('client.ts'),
      read('SocketClient.ts'),
      read('../dist/client.js'),
      read('../dist/client.d.ts'),
      read('../dist/SocketClient.js'),
      read('../dist/SocketClient.d.ts'),
    ]);

    const forbidden =
      /from\s+['"](node:|cloudflare:|\.\/internal\/bridge|\.\/DurabilityError)/;

    const runtimeDurabilityImport =
      /(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]durability(?:\/[^'"]*)?['"]/;

    for (const source of [clientSource, socketClientSource, ...dist]) {
      expect(source).not.toMatch(forbidden);
      expect(source).not.toMatch(runtimeDurabilityImport);
    }

    expect(socketClientSource).not.toMatch(
      /\b(setTimeout|clearTimeout|Date\.now|Math\.random|console\.|JSON\.(parse|stringify)|runForkWith)\b/
    );
  });
});
