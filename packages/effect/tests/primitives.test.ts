import { env, SELF } from 'cloudflare:test';
import { Context, Effect, Fiber, Predicate, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { SocketClient, type SocketClientConfig } from '../src/client.js';
import { Routing } from '../src/routing/index.js';
import {
  EffectPrimitivesTestObject,
  type EffectSocketTestObject,
} from './worker.js';

type ClientWebSocketCtor = NonNullable<SocketClientConfig['webSocket']>;

class RequestTag extends Context.Service<RequestTag, string>()(
  '@durability/effect/tests/primitives.test/RequestTag'
) {}

class TestWebSocket {
  readonly #listeners = new Map<
    string,
    Set<EventListenerOrEventListenerObject>
  >();
  #socket: WebSocket | undefined;
  #closed = false;

  constructor(url: string) {
    const httpUrl = url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
    void this.#connect(httpUrl);
  }

  async #connect(httpUrl: string): Promise<void> {
    const response = await SELF.fetch(httpUrl, {
      headers: { Upgrade: 'websocket', 'x-user': 'alice' },
    });

    const ws = response.webSocket;

    if (!ws) {
      return;
    }

    ws.accept();

    if (this.#closed) {
      ws.close(1000, 'closed before open');

      return;
    }

    this.#socket = ws;

    for (const [type, listeners] of this.#listeners) {
      for (const listener of listeners) {
        ws.addEventListener(type, listener);
      }
    }

    for (const listener of this.#listeners.get('open') ?? []) {
      if (Predicate.isFunction(listener)) {
        listener(new Event('open'));
      } else {
        listener.handleEvent(new Event('open'));
      }
    }
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    let set = this.#listeners.get(type);

    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }

    set.add(listener);
    this.#socket?.addEventListener(type, listener);
  }

  send(data: string): void {
    this.#socket?.send(data);
  }

  close(code?: number, reason?: string): void {
    this.#closed = true;
    this.#socket?.close(code, reason);
  }
}

const testWebSocketCtor: ClientWebSocketCtor = TestWebSocket;

const waitFor = async (
  assertion: () => Promise<void> | void,
  timeoutMs = 5000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  const attempt = async (): Promise<void> => {
    try {
      await assertion();
    } catch (err) {
      if (Date.now() >= deadline) {
        throw err;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));

      return attempt();
    }
  };

  return attempt();
};

const primitivesStub = (name = crypto.randomUUID()) =>
  env.EFFECT_PRIMITIVES_TEST.get(env.EFFECT_PRIMITIVES_TEST.idFromName(name));

describe('SocketClient end-to-end in workerd', () => {
  it('runs RPCs through middleware and logging, maps remote errors to reasons, streams events in wire order, and closes with its scope', async () => {
    const objectId = crypto.randomUUID();
    const middlewareCalls: string[] = [];
    const logged: string[] = [];

    const client = SocketClient.make<EffectSocketTestObject['socket']>({
      url: (id) => `ws://example.com/ws?id=${id}`,
      timeout: '10 seconds',
      pingInterval: '30 seconds',
      webSocket: testWebSocketCtor,
    })
      .with((call) =>
        Effect.gen(function* () {
          const tag = yield* RequestTag;
          middlewareCalls.push(`${tag}:${call.method}`);

          return yield* call.next();
        })
      )
      .with(
        SocketClient.logging((entry) =>
          Effect.sync(() => {
            logged.push(
              entry.ok
                ? `ok:${entry.method}`
                : `failed:${entry.method}:${entry.error.reason.message}`
            );
          })
        )
      );

    const stub = env.EFFECT_SOCKET_TEST.get(
      env.EFFECT_SOCKET_TEST.idFromName(objectId)
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { connection, ...session } = yield* Effect.scoped(
          Effect.gen(function* () {
            const conn = yield* client.connect(objectId);

            const streamFiber = yield* Effect.forkChild(
              Stream.runCollect(conn.events('note').pipe(Stream.take(3)))
            );

            const echo = yield* conn.rpc.echo({ text: 'effect-client' });
            const doubled = yield* conn.rpc.doubleFromString('21');
            const found = yield* conn.rpc.findTodo({ id: 'known' });

            const notFound = yield* conn.rpc.findTodo({ id: 'missing' }).pipe(
              Effect.catchReason('SocketClientError', 'Remote', (reason) =>
                Effect.succeed({
                  remoteName: reason.remoteName,
                  detail: reason.detail,
                })
              )
            );

            const invalid = yield* conn.rpc
              .doubleFromString('abc')
              .pipe(
                Effect.catchReason('SocketClientError', 'Remote', (reason) =>
                  Effect.succeed(reason.remoteName)
                )
              );

            yield* Effect.promise(() => stub.emitNote('live-1'));
            yield* Effect.promise(() => stub.emitNote('live-2'));

            const items = yield* Fiber.join(streamFiber);
            const openStatus = yield* conn.status;

            return {
              connection: conn,
              echo,
              doubled,
              found,
              notFound,
              invalid,
              items,
              openStatus,
            };
          })
        );

        const closedStatus = yield* connection.status;

        const afterClose = yield* connection.rpc
          .echo({ text: 'late' })
          .pipe(
            Effect.catchReason('SocketClientError', 'Closed', (reason) =>
              Effect.succeed(reason.detail)
            )
          );

        return { ...session, closedStatus, afterClose };
      }).pipe(Effect.provideService(RequestTag, 'req-1'))
    );

    expect(result).toEqual({
      echo: 'srv:alice:effect-client',
      doubled: 42,
      found: { id: 'known', title: 'Write tests' },
      notFound: {
        remoteName: 'TodoNotFound',
        detail: 'Todo missing not found',
      },
      invalid: 'SocketInputError',
      items: [
        { _tag: 'Resync', names: ['note'] },
        { _tag: 'Event', name: 'note', payload: { text: 'live-1' } },
        { _tag: 'Event', name: 'note', payload: { text: 'live-2' } },
      ],
      openStatus: 'connected',
      closedStatus: 'closed',
      afterClose: 'Socket connection was closed',
    });
    expect(middlewareCalls).toEqual([
      'req-1:echo',
      'req-1:doubleFromString',
      'req-1:findTodo',
      'req-1:findTodo',
      'req-1:doubleFromString',
      'req-1:echo',
    ]);
    expect(logged).toEqual([
      'ok:echo',
      'ok:doubleFromString',
      'ok:findTodo',
      'failed:findTodo:Todo missing not found',
      expect.stringMatching(/^failed:doubleFromString:/),
      'failed:echo:Socket connection was closed',
    ]);
  });
});

describe('Fanout and Routing in workerd', () => {
  it('delivers with memoize + retry, stores to archive, sends explicit deadLetter to DLQ, and routes via Routing.client', async () => {
    const shardName = crypto.randomUUID();

    const router = Routing.client({
      target: EffectPrimitivesTestObject,
      namespace: () => env.EFFECT_PRIMITIVES_TEST,
      sharding: () => shardName,
      invoke: (
        stub,
        input: { readonly kind: string; readonly value: string }
      ) => stub.enqueueFanout({ body: input }),
    });

    const r1 = await Effect.runPromise(
      router.push({ kind: 'retry-once', value: 'hello' })
    );

    const r2 = await Effect.runPromise(
      router.push({ kind: 'dead', value: 'bad' })
    );

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);

    const stub = primitivesStub(shardName);

    await waitFor(async () => {
      const snap = await stub.snapshotState();
      expect(snap.fanoutDelivered).toEqual(['eff:hello']);
      expect(snap.fanoutMemoCalls).toBe(1);
      expect(snap.fanoutStored).toEqual(['eff:hello', 'eff:bad']);
      expect(snap.fanoutDlq).toEqual(['eff:worker:bad']);
    });

    const load = await stub.fanoutLoad();
    expect(load.outbound.pendingDeliveries).toBe(0);
  });
});

describe('Log in workerd', () => {
  it('appends, trims to Effect cold storage, rehydrates reads, commits cursors, and routes poison leases', async () => {
    const stub = primitivesStub();
    const res = await stub.runLogScenario();

    expect(res.appended.success).toBe(true);
    expect(res.trimmed).toBe(2);
    expect(res.bounds).toEqual({
      oldestOffset: 0,
      hotOffset: 2,
      nextOffset: 4,
    });
    expect(res.coldTexts).toEqual(['a', 'b']);
    expect(res.hotTexts).toEqual(['c', 'd']);
    expect(res.unsetCursor).toBeUndefined();
    expect(res.cursor).toBe(2);
    expect(res.staleAck).toBe('Log lease "missing-batch" is not held');
    expect(res.cursors).toEqual({ reader: 2 });

    const snap = await stub.snapshotState();
    expect(snap.coldSegmentCount).toBe(1);
    expect(snap.poisonedBatches).toHaveLength(1);
    expect(snap.poisonedBatches[0]).toMatch(/^eff:/);
  });
});

describe('Log.stream and Log.withLease in workerd', () => {
  it('streams across pages, acks on success, redelivers after a failure, and fails the stream with LogTruncated', async () => {
    const stub = primitivesStub();
    const res = await stub.runLogStreamScenario();

    expect(res).toEqual({
      all: [1, 2, 3, 4, 5],
      tail: [3, 4],
      first: [1, 2],
      failed: [3, 4],
      redelivered: [3, 4],
      last: [5],
      empty: undefined,
      cursor: 5,
      discarded: 2,
      truncated: { requestedOffset: 0, oldestOffset: 2 },
    });
  });
});

describe('Tracker in workerd', () => {
  it('tracks Effect Operations, Alarms, and custom Effect sources, resolves handle.wait, and streams across pages', async () => {
    const stub = primitivesStub();
    const res = await stub.runTrackerScenario();

    expect(res.waited).toEqual({ status: 'completed', result: 'eff:42' });
    expect(res.missing).toBe(true);
    expect(res.sources).toEqual(['alarms', 'custom', 'ops', 'ops', 'ops']);
    expect([...res.streamed].sort()).toEqual([
      'alarms:ping',
      'custom:custom-1',
      'ops:op-1',
      'ops:op-2',
      'ops:op-3',
    ]);
    expect([...res.streamedOps].sort()).toEqual(['op-1', 'op-2', 'op-3']);
  });
});

describe('Outbox in workerd', () => {
  it('coalesces versions, honors entry.retry, and publishes with captured services', async () => {
    const stub = primitivesStub();

    const v1 = await stub.stageOutbox('k1', 'first');
    const v2 = await stub.stageOutbox('k1', 'second');
    expect(v2).toBeGreaterThan(v1);

    await waitFor(async () => {
      const snap = await stub.snapshotState();
      expect(snap.outboxPublished).toEqual([`eff:k1@${v2}=second`]);
    });
  });
});

describe('Topology and Topology.client in workerd', () => {
  it('publishes snapshots, delivers state channels, and reads through Topology.client', async () => {
    const stub = primitivesStub();
    const res = await stub.runTopologyScenario();

    expect(res).toEqual({
      published: true,
      snapVersion: 1,
      viewSource: 'published',
      zone: 'us-east',
    });

    await waitFor(async () => {
      const snap = await stub.snapshotState();
      expect(snap.topologyDeliveries).toEqual(['eff:m1:us-east:10']);
      expect(snap.topologyPublishedKeys).toEqual(['g1']);
    });
  });
});

describe('Schedule in workerd', () => {
  it('runs scheduled ticks with services, delivers outcomes, and interrupts timed-out runs via run.signal', async () => {
    const stub = primitivesStub();
    const normal = await stub.setNormalSchedule(50);

    expect(normal.scheduled).toBe(true);
    expect((await stub.getNormalSchedule())?.version).toBe(1);

    const timeout = await stub.setTimeoutSchedule(50);

    expect(timeout.scheduled).toBe(true);

    await waitFor(async () => {
      const snap = await stub.snapshotState();
      expect(snap.scheduleRuns).toEqual([`eff:${normal.due}`]);
      expect(snap.scheduleOutcomes).toContain(`eff:${normal.due}:complete`);
      expect(snap.scheduleOutcomes).toContain('timeout:errored');
      expect(snap.scheduleInterrupts).toContain('onInterrupt');
      expect(snap.scheduleInterrupts).toContain('scope-finalizer');
    });
  });
});

describe('Semaphore and SemaphoreQueue in workerd', () => {
  it('coordinates permits across two Durable Objects through Semaphore.client.with(timeout) and SemaphoreQueue.make', async () => {
    const key = crypto.randomUUID();
    const stub = primitivesStub();

    const enqueued = await stub.enqueueSemaphoreItem(key, 'job-1', 'payload-1');
    expect(enqueued.queued).toEqual(['job-1']);

    await waitFor(async () => {
      const snap = await stub.snapshotState();
      expect(snap.admittedItems).toEqual(['eff:job-1:payload-1']);
    });

    expect(await stub.semaphoreItemStatus('job-1')).toMatchObject({
      state: 'admitted',
    });

    const released = await stub.releaseSemaphoreItem('job-1');
    expect(released).toBe(true);
    expect(await stub.semaphoreItemStatus('job-1')).toBeUndefined();
    expect(await stub.semaphoreProtocolReason()).toBe(
      'Semaphore keys must be non-empty strings'
    );

    const usage = await stub.semaphoreQueueUsage();
    expect(usage.admitted).toBe(0);
  });
});
