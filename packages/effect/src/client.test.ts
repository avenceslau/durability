import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, Fiber, Predicate, Schema, Stream } from 'effect';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  SocketClient,
  SocketClientError,
  type DurabilitySocketClientConfig,
  type OutboundOf,
  type SocketClientEvent,
} from './client.js';
import type * as Socket from './Socket.js';

type ClientWebSocketCtor = NonNullable<
  DurabilitySocketClientConfig['webSocket']
>;

type MockEvent = {
  readonly data?: string;
  readonly code?: number;
  readonly reason?: string;
};

type MockServerFrame =
  | {
      readonly v: 1;
      readonly type: 'result';
      readonly id: string;
      readonly output: unknown;
    }
  | {
      readonly v: 1;
      readonly type: 'error';
      readonly id: string;
      readonly error: { readonly name: string; readonly message: string };
    }
  | {
      readonly v: 1;
      readonly type: 'subscribed';
      readonly id: string;
      readonly seq: number;
      readonly replayed: boolean;
    }
  | {
      readonly v: 1;
      readonly type: 'event';
      readonly seq: number;
      readonly name: string;
      readonly payload: unknown;
    };

type MockListener = (event: MockEvent) => void;

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, Set<MockListener>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    const fn: MockListener = Predicate.isFunction(listener)
      ? (event) => {
          // SAFETY: test mock only dispatches `MockEvent` payloads read by
          // `DurabilitySocketClient`'s message/close/open handlers.
          listener(event as Event);
        }
      : (event) => {
          // SAFETY: test mock only dispatches `MockEvent` payloads.
          listener.handleEvent(event as Event);
        };

    let set = this.#listeners.get(type);

    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }

    set.add(fn);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.emit('close', { code: 1000, reason: 'closed' });
  }

  emit(type: string, event: MockEvent = {}): void {
    const set = this.#listeners.get(type);

    if (set === undefined) {
      return;
    }

    for (const listener of [...set]) {
      listener(event);
    }
  }

  open(): void {
    this.emit('open');
  }

  receive(frame: MockServerFrame): void {
    this.emit('message', { data: JSON.stringify(frame) });
  }
}

const mockWebSocketCtor: ClientWebSocketCtor = MockWebSocket;

const clientCallFrameSchema = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  input: Schema.optional(Schema.Unknown),
});

const subscribeFrameSchema = Schema.Struct({
  id: Schema.String,
  names: Schema.Array(Schema.String),
});

type TestEffectSocket = Effect.Success<
  ReturnType<
    typeof Socket.make<
      {
        readonly ping: {
          readonly input: ReturnType<
            typeof Schema.toStandardSchemaV1<typeof Schema.Undefined>
          >;
          readonly handle: () => Effect.Effect<'pong'>;
        };
        readonly double: {
          readonly input: ReturnType<
            typeof Schema.toStandardSchemaV1<typeof Schema.FiniteFromString>
          >;
          readonly handle: (n: number) => Effect.Effect<number>;
        };
      },
      {
        readonly created: Socket.SocketOutboundEvent<{ readonly id: string }>;
        readonly deleted: Socket.SocketOutboundEvent<string>;
      }
    >
  >
>;

describe('SocketClient (@durability/effect/client)', () => {
  it('runs typed RPC calls, narrows SocketClientError with catchReason, and closes on Scope finalization', async () => {
    MockWebSocket.instances = [];
    const seenTransforms: string[] = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      timeoutMs: 1000,
      webSocket: mockWebSocketCtor,
    }).with(async ({ method, next }) => {
      seenTransforms.push(method);

      return next();
    });

    let capturedSocket: MockWebSocket | undefined;

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('alpha');

          const pingFiber = yield* Effect.forkChild(conn.rpc.ping());
          const doubleFiber = yield* Effect.forkChild(conn.rpc.double('21'));

          const failFiber = yield* Effect.forkChild(
            conn.rpc
              .double('bad')
              .pipe(
                Effect.catchReason('SocketClientError', 'Remote', (reason) =>
                  Effect.succeed(`remote:${reason.remoteName}:${reason.detail}`)
                )
              )
          );

          yield* Effect.yieldNow;

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          expect(ws?.url).toBe('wss://example.test/rooms/alpha');
          capturedSocket = ws;

          ws?.open();

          for (const text of ws?.sent ?? []) {
            const frame = yield* Schema.decodeUnknownEffect(
              clientCallFrameSchema
            )(JSON.parse(text));

            if (frame.method === 'ping') {
              ws?.receive({
                v: 1,
                type: 'result',
                id: frame.id,
                output: 'pong',
              });
            } else if (frame.input === '21') {
              ws?.receive({ v: 1, type: 'result', id: frame.id, output: 42 });
            } else {
              ws?.receive({
                v: 1,
                type: 'error',
                id: frame.id,
                error: { name: 'BadInput', message: 'not a number' },
              });
            }
          }

          const pong = yield* Fiber.join(pingFiber);
          const doubled = yield* Fiber.join(doubleFiber);
          const caught = yield* Fiber.join(failFiber);

          return { pong, doubled, caught };
        })
      )
    );

    expect(result).toEqual({
      pong: 'pong',
      doubled: 42,
      caught: 'remote:BadInput:not a number',
    });
    expect(seenTransforms).toEqual(['ping', 'double', 'double']);
    expect(capturedSocket?.closed).toBe(true);
  });

  it('streams events and resync notices in exact wire order and ends on close', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    const collected = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('beta');

          const eventFiber = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created', 'deleted', 'created'))
          );

          const statusFiber = yield* Effect.forkChild(
            Stream.runCollect(conn.statusChanges)
          );

          yield* Effect.yieldNow;

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          ws?.open();

          const subText = ws?.sent.find((text: string) =>
            text.includes('"subscribe"')
          );

          expect(subText).toBeDefined();

          const subFrame = yield* Schema.decodeUnknownEffect(
            subscribeFrameSchema
          )(JSON.parse(subText ?? '{}'));

          expect(subFrame.names).toEqual(['created', 'deleted']);

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: subFrame.id,
            seq: 10,
            replayed: false,
          });
          ws?.receive({
            v: 1,
            type: 'event',
            seq: 11,
            name: 'created',
            payload: { id: 'todo-1' },
          });
          ws?.receive({
            v: 1,
            type: 'event',
            seq: 12,
            name: 'deleted',
            payload: 'todo-1',
          });

          yield* conn.close;

          const events = yield* Fiber.join(eventFiber);
          const statuses = yield* Fiber.join(statusFiber);

          return { events, statuses };
        })
      )
    );

    expect(collected.events).toEqual([
      { _tag: 'Resync', names: ['created', 'deleted'] },
      { _tag: 'Event', name: 'created', payload: { id: 'todo-1' } },
      { _tag: 'Event', name: 'deleted', payload: 'todo-1' },
    ]);
    expect(collected.statuses).toContain('connected');
    expect(collected.statuses[collected.statuses.length - 1]).toBe('closed');
  });

  it('maps closed connections to SocketClientError with Closed reason', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    const caughtMessage = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('closed-room');
          yield* conn.close;

          return yield* conn.rpc
            .ping()
            .pipe(
              Effect.catchReason('SocketClientError', 'Closed', (reason) =>
                Effect.succeed(reason.message)
              )
            );
        })
      )
    );

    expect(caughtMessage).toContain('closed');
  });

  it('infers RPC Encoded inputs, Outputs, and Event union types', () => {
    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/${id}`,
    });

    type Conn = Effect.Success<ReturnType<typeof client.connect>>;

    expectTypeOf<Conn['rpc']['ping']>().toEqualTypeOf<
      () => Effect.Effect<'pong', SocketClientError>
    >();
    expectTypeOf<Conn['rpc']['double']>().toEqualTypeOf<
      (input: string) => Effect.Effect<number, SocketClientError>
    >();

    type Ev = SocketClientEvent<
      {
        readonly created: Socket.SocketOutboundEvent<{ readonly id: string }>;
        readonly deleted: Socket.SocketOutboundEvent<string>;
      },
      'created' | 'deleted'
    >;

    expectTypeOf<Ev>().toEqualTypeOf<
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

  it('scopes Resync notices per stream and sends initial Resync to late subscribers of an active event', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('scoped-resync');

          const createdFiber1 = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created'))
          );

          yield* Effect.yieldNow;

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          ws?.open();

          const sub1 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[0] ?? '{}')
          );

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: sub1.id,
            seq: 1,
            replayed: false,
          });

          const deletedFiber = yield* Effect.forkChild(
            Stream.runCollect(conn.events('deleted'))
          );

          yield* Effect.yieldNow;

          const sub2 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[1] ?? '{}')
          );

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: sub2.id,
            seq: 2,
            replayed: true,
          });

          const createdFiber2 = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created'))
          );

          yield* Effect.yieldNow;

          ws?.receive({
            v: 1,
            type: 'event',
            seq: 3,
            name: 'created',
            payload: { id: 'todo-9' },
          });

          yield* conn.close;

          return {
            created1: yield* Fiber.join(createdFiber1),
            deleted: yield* Fiber.join(deletedFiber),
            created2: yield* Fiber.join(createdFiber2),
          };
        })
      )
    );

    expect(result.created1).toEqual([
      { _tag: 'Resync', names: ['created'] },
      { _tag: 'Event', name: 'created', payload: { id: 'todo-9' } },
    ]);
    expect(result.deleted).toEqual([{ _tag: 'Resync', names: ['deleted'] }]);
    expect(result.created2).toEqual([
      { _tag: 'Resync', names: ['created'] },
      { _tag: 'Event', name: 'created', payload: { id: 'todo-9' } },
    ]);
  });

  it('delivers initial Resync to late subscribers after a replayed reconnect or raw.on subscription', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('reconnect-resync');
            const stopRaw = conn.raw.on.deleted(() => undefined);

            const firstFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            const rawHeldLate = yield* Effect.forkChild(
              Stream.runCollect(conn.events('deleted'))
            );

            yield* Effect.yieldNow;

            ws1?.emit('close', { code: 1006, reason: 'drop' });

            const lateWhileDisconnected = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;
            vi.advanceTimersByTime(1000);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[0] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 2,
              replayed: true,
            });

            stopRaw();
            yield* conn.close;

            return {
              first: yield* Fiber.join(firstFiber),
              lateWhileDisconnected: yield* Fiber.join(lateWhileDisconnected),
              rawHeldLate: yield* Fiber.join(rawHeldLate),
            };
          })
        )
      );

      expect(result.first).toEqual([{ _tag: 'Resync', names: ['created'] }]);
      expect(result.lateWhileDisconnected).toEqual([
        { _tag: 'Resync', names: ['created'] },
      ]);
      expect(result.rawHeldLate).toEqual([
        { _tag: 'Resync', names: ['deleted'] },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates Resync on connected resubscribe and preserves Resync across empty and partial reconnects', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    const connectedResub = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('connected-resub');

          const firstFiber = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created').pipe(Stream.take(1)))
          );

          yield* Effect.yieldNow;

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          ws?.open();

          const sub1 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[0] ?? '{}')
          );

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: sub1.id,
            seq: 1,
            replayed: false,
          });

          const first = yield* Fiber.join(firstFiber);

          const unsubFrame = yield* Schema.decodeUnknownEffect(
            subscribeFrameSchema
          )(JSON.parse(ws?.sent[1] ?? '{}'));

          expect(unsubFrame.names).toEqual([]);

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: unsubFrame.id,
            seq: 2,
            replayed: true,
          });

          const secondFiber = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created'))
          );

          yield* Effect.yieldNow;

          const sub2 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[2] ?? '{}')
          );

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: sub2.id,
            seq: 3,
            replayed: true,
          });
          ws?.receive({
            v: 1,
            type: 'event',
            seq: 4,
            name: 'created',
            payload: { id: 'after-resub' },
          });

          yield* conn.close;

          return {
            first,
            second: yield* Fiber.join(secondFiber),
          };
        })
      )
    );

    expect(connectedResub.first).toEqual([
      { _tag: 'Resync', names: ['created'] },
    ]);
    expect(connectedResub.second).toEqual([
      { _tag: 'Resync', names: ['created'] },
      { _tag: 'Event', name: 'created', payload: { id: 'after-resub' } },
    ]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      MockWebSocket.instances = [];

      const reconnectResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('reconnect-all-cases');
            const stopCreated = conn.raw.on.created(() => undefined);
            const stopDeleted = conn.raw.on.deleted(() => undefined);

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            ws1?.emit('close', { code: 1006, reason: 'drop-1' });
            stopDeleted();

            vi.advanceTimersByTime(1000);
            expect(MockWebSocket.instances.length).toBeGreaterThan(1);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[0] ?? '{}'));

            expect(sub2.names).toEqual(['created']);

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 2,
              replayed: true,
            });

            const deletedFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('deleted').pipe(Stream.take(1)))
            );

            yield* Effect.yieldNow;

            const sub3 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[1] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub3.id,
              seq: 3,
              replayed: true,
            });

            const deleted = yield* Fiber.join(deletedFiber);

            ws2?.emit('close', { code: 1006, reason: 'drop-2' });
            stopCreated();

            vi.advanceTimersByTime(1000);

            const ws3 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws3?.open();
            expect(ws3?.sent).toEqual([]);

            const createdAfterEmptyReconnect = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const sub4 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws3?.sent[0] ?? '{}'));

            ws3?.receive({
              v: 1,
              type: 'subscribed',
              id: sub4.id,
              seq: 4,
              replayed: true,
            });

            yield* conn.close;

            return {
              deleted,
              created: yield* Fiber.join(createdAfterEmptyReconnect),
            };
          })
        )
      );

      expect(reconnectResult.deleted).toEqual([
        { _tag: 'Resync', names: ['deleted'] },
      ]);
      expect(reconnectResult.created).toEqual([
        { _tag: 'Resync', names: ['created'] },
      ]);

      MockWebSocket.instances = [];

      const secondGapResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('second-replay-gap');

            const fiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            ws1?.emit('close', { code: 1006, reason: 'gap-drop' });
            vi.advanceTimersByTime(1000);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[0] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 20,
              replayed: false,
            });
            ws2?.receive({
              v: 1,
              type: 'event',
              seq: 21,
              name: 'created',
              payload: { id: 'after-gap' },
            });

            yield* conn.close;

            return yield* Fiber.join(fiber);
          })
        )
      );

      expect(secondGapResult).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Event', name: 'created', payload: { id: 'after-gap' } },
      ]);

      MockWebSocket.instances = [];

      const lateJoinDuringReconnectGap = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('late-join-reconnect-gap');

            const existingFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            ws1?.emit('close', { code: 1006, reason: 'gap-before-late-join' });
            vi.advanceTimersByTime(1000);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();

            const lateFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[0] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 30,
              replayed: false,
            });
            ws2?.receive({
              v: 1,
              type: 'event',
              seq: 31,
              name: 'created',
              payload: { id: 'after-late-gap' },
            });

            yield* conn.close;

            return {
              existing: yield* Fiber.join(existingFiber),
              late: yield* Fiber.join(lateFiber),
            };
          })
        )
      );

      expect(lateJoinDuringReconnectGap.existing).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Event', name: 'created', payload: { id: 'after-late-gap' } },
      ]);
      expect(lateJoinDuringReconnectGap.late).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Event', name: 'created', payload: { id: 'after-late-gap' } },
      ]);

      MockWebSocket.instances = [];

      const connectedResyncAfterLateJoin = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('connected-resync-after-join');

            const firstFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            const lateFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const deletedFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('deleted'))
            );

            yield* Effect.yieldNow;

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[1] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 50,
              replayed: false,
            });

            yield* conn.close;

            return {
              first: yield* Fiber.join(firstFiber),
              late: yield* Fiber.join(lateFiber),
              deleted: yield* Fiber.join(deletedFiber),
            };
          })
        )
      );

      expect(connectedResyncAfterLateJoin.first).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Resync', names: ['created'] },
      ]);
      expect(connectedResyncAfterLateJoin.late).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Resync', names: ['created'] },
      ]);
      expect(connectedResyncAfterLateJoin.deleted).toEqual([
        { _tag: 'Resync', names: ['deleted'] },
      ]);

      MockWebSocket.instances = [];

      const multiNameEmptyReconnect = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('multi-name-empty-reconnect');

            const initialFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created', 'deleted'))
            );

            yield* Effect.yieldNow;

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            ws1?.emit('close', { code: 1006, reason: 'drop-after-both' });

            yield* Fiber.interrupt(initialFiber);

            vi.advanceTimersByTime(1000);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();
            expect(ws2?.sent).toEqual([]);

            const bothFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created', 'deleted'))
            );

            yield* Effect.yieldNow;

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[0] ?? '{}'));

            const sub3 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[1] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 2,
              replayed: true,
            });
            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: sub3.id,
              seq: 2,
              replayed: true,
            });

            yield* conn.close;

            return yield* Fiber.join(bothFiber);
          })
        )
      );

      expect(multiNameEmptyReconnect).toEqual([
        { _tag: 'Resync', names: ['created'] },
        { _tag: 'Resync', names: ['deleted'] },
      ]);

      MockWebSocket.instances = [];

      const resubscribeWithReplayGapAndReplayedEvent = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('resubscribe-gap-and-replay');

            const seen: Array<
              SocketClientEvent<OutboundOf<TestEffectSocket>, 'created'>
            > = [];

            const firstFiber = yield* Effect.forkChild(
              Stream.runCollect(Stream.take(conn.events('created'), 1))
            );

            yield* Effect.yieldNow;

            const ws =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[0] ?? '{}'));

            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            yield* Fiber.join(firstFiber);

            const unsub = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[1] ?? '{}'));

            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: unsub.id,
              seq: 2,
              replayed: true,
            });

            const gapFiber = yield* Effect.forkChild(
              Stream.runForEach(conn.events('created'), (item) =>
                Effect.sync(() => {
                  seen.push(item);
                })
              )
            );

            yield* Effect.yieldNow;

            // No premature Resync before the server acknowledges the subscribe.
            const beforeAckCount = seen.length;

            const sub2 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[2] ?? '{}'));

            // Server sends a replayed event before `subscribed`.
            ws?.receive({
              v: 1,
              type: 'event',
              seq: 3,
              name: 'created',
              payload: { id: 'replayed-before-ack' },
            });
            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: sub2.id,
              seq: 3,
              replayed: true,
            });

            yield* Effect.yieldNow;

            // Pipelined `[created, deleted]` followed by `[deleted]` acked in order.
            const stopDeleted = conn.raw.on.deleted(() => undefined);

            yield* Fiber.interrupt(gapFiber);

            const subBoth = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[3] ?? '{}'));

            const subOnlyDeleted = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[4] ?? '{}'));

            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: subBoth.id,
              seq: 4,
              replayed: true,
            });
            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: subOnlyDeleted.id,
              seq: 4,
              replayed: true,
            });

            // Two streams joining concurrently while resubscribe is in flight.
            const thirdA = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const thirdB = yield* Effect.forkChild(
              Stream.runCollect(conn.events('created'))
            );

            yield* Effect.yieldNow;

            const subResub = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws?.sent[5] ?? '{}'));

            ws?.receive({
              v: 1,
              type: 'subscribed',
              id: subResub.id,
              seq: 10,
              replayed: false,
            });

            stopDeleted();
            yield* conn.close;

            return {
              beforeAckCount,
              seen,
              thirdA: yield* Fiber.join(thirdA),
              thirdB: yield* Fiber.join(thirdB),
            };
          })
        )
      );

      expect(resubscribeWithReplayGapAndReplayedEvent.beforeAckCount).toBe(0);
      expect(resubscribeWithReplayGapAndReplayedEvent.seen).toEqual([
        {
          _tag: 'Event',
          name: 'created',
          payload: { id: 'replayed-before-ack' },
        },
        { _tag: 'Resync', names: ['created'] },
      ]);
      expect(resubscribeWithReplayGapAndReplayedEvent.thirdA).toEqual([
        { _tag: 'Resync', names: ['created'] },
      ]);
      expect(resubscribeWithReplayGapAndReplayedEvent.thirdB).toEqual([
        { _tag: 'Resync', names: ['created'] },
      ]);

      MockWebSocket.instances = [];

      const statusReentrancyResult = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect('status-connected-reentrancy');
            const stopCreated = conn.raw.on.created(() => undefined);
            const stopDeleted = conn.raw.on.deleted(() => undefined);

            const ws1 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws1?.open();

            const sub1 = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws1?.sent[0] ?? '{}'));

            ws1?.receive({
              v: 1,
              type: 'subscribed',
              id: sub1.id,
              seq: 1,
              replayed: false,
            });

            ws1?.emit('close', {
              code: 1006,
              reason: 'drop-before-reentrancy',
            });
            stopDeleted();

            const services = yield* Effect.context<never>();
            const runFork = Effect.runForkWith(services);

            let reentrantFiber:
              | Fiber.Fiber<
                  ReadonlyArray<
                    SocketClientEvent<OutboundOf<TestEffectSocket>, 'deleted'>
                  >
                >
              | undefined;

            const stopStatus = conn.raw.on.status((nextStatus) => {
              if (nextStatus === 'connected' && reentrantFiber === undefined) {
                reentrantFiber = runFork(
                  Stream.runCollect(conn.events('deleted'))
                );
              }
            });

            vi.advanceTimersByTime(1000);

            const ws2 =
              MockWebSocket.instances[MockWebSocket.instances.length - 1];

            ws2?.open();

            yield* Effect.yieldNow;

            const frames = ws2?.sent ?? [];

            for (const rawFrame of frames) {
              const parsed = yield* Schema.decodeUnknownEffect(
                subscribeFrameSchema
              )(JSON.parse(rawFrame));

              ws2?.receive({
                v: 1,
                type: 'subscribed',
                id: parsed.id,
                seq: 2,
                replayed: true,
              });
            }

            // Trigger a subsequent genuine replay gap on the same connection.
            const stopExtra = conn.raw.on.created(() => undefined);

            stopCreated();
            stopExtra();

            const unsubCreated = yield* Schema.decodeUnknownEffect(
              subscribeFrameSchema
            )(JSON.parse(ws2?.sent[ws2.sent.length - 1] ?? '{}'));

            ws2?.receive({
              v: 1,
              type: 'subscribed',
              id: unsubCreated.id,
              seq: 50,
              replayed: false,
            });

            stopStatus();
            yield* conn.close;

            return reentrantFiber ? yield* Fiber.join(reentrantFiber) : [];
          })
        )
      );

      expect(statusReentrancyResult).toEqual([
        { _tag: 'Resync', names: ['deleted'] },
        { _tag: 'Resync', names: ['deleted'] },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stale in-flight subscribe acknowledgments for replacement streams while preserving raw.on.resync', async () => {
    MockWebSocket.instances = [];

    const client = SocketClient.make<TestEffectSocket>({
      url: (id) => `wss://example.test/rooms/${id}`,
      webSocket: mockWebSocketCtor,
    });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('stale-ack-pipeline');
          const rawResyncs: Array<ReadonlyArray<string>> = [];

          const seen: Array<
            SocketClientEvent<OutboundOf<TestEffectSocket>, 'created'>
          > = [];

          const stopRawResync = conn.raw.on.resync((info) => {
            rawResyncs.push(info.names);
          });

          const stopRawCreated = conn.raw.on.created(() => undefined);

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          ws?.open();

          // F1: `[created]` sent by raw listener, then F2: `[]` sent on removal.
          stopRawCreated();

          // F3: `[created]` sent by replacement Effect stream.
          const replacementFiber = yield* Effect.forkChild(
            Stream.runForEach(conn.events('created'), (item) =>
              Effect.sync(() => {
                seen.push(item);
              })
            )
          );

          yield* Effect.yieldNow;

          const f1 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[0] ?? '{}')
          );

          const f2 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[1] ?? '{}')
          );

          const f3 = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[2] ?? '{}')
          );

          expect(f1.names).toEqual(['created']);
          expect(f2.names).toEqual([]);
          expect(f3.names).toEqual(['created']);

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: f1.id,
            seq: 1,
            replayed: false,
          });

          yield* Effect.yieldNow;

          const afterF1Count = seen.length;

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: f2.id,
            seq: 2,
            replayed: true,
          });

          yield* Effect.yieldNow;

          const afterF2Count = seen.length;

          ws?.receive({
            v: 1,
            type: 'subscribed',
            id: f3.id,
            seq: 3,
            replayed: true,
          });

          yield* Effect.yieldNow;

          stopRawResync();
          yield* conn.close;
          yield* Fiber.join(replacementFiber);

          return {
            afterF1Count,
            afterF2Count,
            seen,
            rawResyncs,
          };
        })
      )
    );

    expect(result.afterF1Count).toBe(0);
    expect(result.afterF2Count).toBe(0);
    expect(result.seen).toEqual([{ _tag: 'Resync', names: ['created'] }]);
    expect(result.rawResyncs).toEqual([['created'], ['created']]);
  });

  it('supports prototype getter configs and unicode-escaped subscribed frames', async () => {
    MockWebSocket.instances = [];

    let webSocketReads = 0;
    let timeoutReads = 0;

    class GetterConfig {
      get url(): (id: string) => string {
        return (id) => `wss://example.test/getters/${id}`;
      }

      get webSocket(): ClientWebSocketCtor {
        webSocketReads += 1;

        return mockWebSocketCtor;
      }

      get timeoutMs(): number {
        timeoutReads += 1;

        return 5000;
      }
    }

    const client = SocketClient.make<TestEffectSocket>(new GetterConfig());

    expect(webSocketReads).toBe(1);
    expect(timeoutReads).toBe(1);

    const items = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const conn = yield* client.connect('getter-room');

          const fiber = yield* Effect.forkChild(
            Stream.runCollect(conn.events('created'))
          );

          yield* Effect.yieldNow;

          const ws =
            MockWebSocket.instances[MockWebSocket.instances.length - 1];

          expect(ws?.url).toBe('wss://example.test/getters/getter-room');
          ws?.open();

          const sub = yield* Schema.decodeUnknownEffect(subscribeFrameSchema)(
            JSON.parse(ws?.sent[0] ?? '{}')
          );

          ws?.emit('message', {
            data: `{"v":1,"type":"subscr\\u0069bed","id":${JSON.stringify(sub.id)},"seq":1,"replayed":false}`,
          });

          yield* conn.close;

          return yield* Fiber.join(fiber);
        })
      )
    );

    expect(items).toEqual([{ _tag: 'Resync', names: ['created'] }]);
  });

  it('keeps client sources and built bundles free of server durability imports', async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const distDir = resolve(dir, '../dist');

    const files = await Promise.all([
      readFile(resolve(dir, 'client.ts'), 'utf8'),
      readFile(resolve(dir, 'SocketClient.ts'), 'utf8'),
      readFile(resolve(distDir, 'client.js'), 'utf8'),
      readFile(resolve(distDir, 'client.d.ts'), 'utf8'),
      readFile(resolve(distDir, 'SocketClient.js'), 'utf8'),
      readFile(resolve(distDir, 'SocketClient.d.ts'), 'utf8'),
    ]);

    for (const source of files) {
      expect(source).not.toMatch(/from\s+['"]durability['"]/);
      expect(source).not.toMatch(/from\s+['"]durability\/socket['"]/);
      expect(source).not.toMatch(/from\s+['"]durability\/routing['"]/);
      expect(source).not.toMatch(/from\s+['"]durability\/experimental/);
      expect(source).not.toMatch(/from\s+['"]\.\/internal\/bridge/);
      expect(source).not.toMatch(/from\s+['"]\.\/DurabilityError/);
      expect(source).not.toMatch(/from\s+['"]cloudflare:workers['"]/);
    }
  });
});
