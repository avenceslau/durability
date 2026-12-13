import { runInDurableObject, SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { DurabilitySocketClient, SocketRemoteError } from 'durability/client';
import { describe, expect, it } from 'vitest';
import type { EffectSocketTestObject } from './worker.js';

const waitFor = async (
  assertion: () => Promise<void>,
  remaining = 80
): Promise<void> => {
  try {
    await assertion();
  } catch (err) {
    if (remaining === 0) {
      throw err;
    }

    await scheduler.wait(25);
    await waitFor(assertion, remaining - 1);
  }
};

const effectStub = () => env.EFFECT_TEST.get(env.EFFECT_TEST.newUniqueId());

const alarmRow = (stub: ReturnType<typeof effectStub>, name: string) =>
  runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{
          status: string;
          attempt: number;
          last_error_name: string | null;
        }>(
          'SELECT status, attempt, last_error_name FROM durability_alarms WHERE name = ?',
          name
        )
        .toArray()[0]
  );

class TestWebSocket extends EventTarget {
  readyState = 0;
  #ws: WebSocket | undefined;

  constructor(url: string) {
    super();

    void SELF.fetch(url.replace(/^ws/, 'http'), {
      headers: { Upgrade: 'websocket', 'x-user': 'alice' },
    }).then((response) => {
      const ws = response.webSocket;

      if (!ws) {
        this.dispatchEvent(new CloseEvent('close', { code: 1006 }));

        return undefined;
      }

      ws.accept();
      ws.addEventListener('message', (message) => {
        this.dispatchEvent(new MessageEvent('message', { data: message.data }));
      });
      ws.addEventListener('close', (closed) => {
        this.readyState = 3;
        this.dispatchEvent(
          new CloseEvent('close', { code: closed.code, reason: closed.reason })
        );
      });
      this.#ws = ws;
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));

      return undefined;
    });
  }

  send(data: string): void {
    this.#ws?.send(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.#ws?.close(code, reason);
  }
}

describe('Operations in workerd', () => {
  it('runs an operation once per id with captured services and AttemptRunner', async () => {
    const stub = effectStub();

    await stub.double('op-1', 21);
    await stub.double('op-1', 21);

    await waitFor(async () => {
      expect(await stub.doubleResult('op-1')).toEqual({
        status: 'completed',
        result: 42,
      });
    });

    const runs = await stub.runs();
    expect(runs).toContain('double:op-1:operation:double');
    expect(runs.filter((entry) => entry.startsWith('double:'))).toHaveLength(1);
    expect(runs).toContain('lifecycle:op:attempt_settled');

    const infos = await stub.attemptInfos();
    expect(infos).toContainEqual({
      kind: 'operation',
      name: 'double',
      id: 'op-1',
      attempt: 1,
    });
  });

  it('retries typed Effect failures until success', async () => {
    const stub = effectStub();

    await stub.flaky('flaky-1', 3);

    await waitFor(async () => {
      expect(await stub.flakyResult('flaky-1')).toEqual({
        status: 'completed',
        result: 'ok:3',
      });
    });

    const runs = (await stub.runs()).filter((entry) =>
      entry.startsWith('flaky:')
    );

    expect(runs).toEqual(['flaky:1', 'flaky:2', 'flaky:3']);
  });

  it('stops retrying immediately when a typed error has isRetryable = false', async () => {
    const stub = effectStub();

    await stub.fatal('fatal-1');

    await waitFor(async () => {
      expect(await stub.fatalResult('fatal-1')).toEqual({
        status: 'failed',
        attempt: 1,
        error: {
          name: 'FatalError',
          message: 'fatal on attempt 1',
        },
      });
    });

    await scheduler.wait(80);

    const runs = (await stub.runs()).filter((entry) =>
      entry.startsWith('fatal:')
    );

    expect(runs).toEqual(['fatal:1']);
  });

  it('honors RetryAfterError retry floor from an Effect handler', async () => {
    const stub = effectStub();

    await stub.retryFloor('floor-1', 120);

    await waitFor(async () => {
      expect(await stub.retryFloorResult('floor-1')).toEqual({
        status: 'completed',
        result: 'passed',
      });
    });

    const entries = (await stub.runs())
      .filter((entry) => entry.startsWith('retryFloor:'))
      .map((entry) => Number(entry.split(':')[2]));

    expect(entries).toHaveLength(2);
    expect(entries[1]! - entries[0]!).toBeGreaterThanOrEqual(100);
  });

  it('interrupts timed-out operations and runs both onInterrupt and Scope finalizers', async () => {
    const stub = effectStub();

    await stub.hangOp('hang-1');

    await waitFor(async () => {
      expect(await stub.hangOpResult('hang-1')).toEqual({
        status: 'failed',
        attempt: 1,
        error: {
          name: 'DurableAttemptTimeoutError',
          message: expect.any(String),
        },
      });
    });

    await waitFor(async () => {
      const runs = (await stub.runs()).filter((entry) =>
        entry.startsWith('hang:')
      );

      expect(runs).toEqual([
        'hang:acquired',
        'hang:interrupted',
        'hang:released',
      ]);
    });
  });

  it('persists memoized successes across retries without persisting failed memo Effects', async () => {
    const stub = effectStub();

    await stub.memoFlow('memo-1', 'k');

    await waitFor(async () => {
      expect(await stub.memoFlowResult('memo-1')).toEqual({
        status: 'completed',
        result: 'v:ctx-ok:recovered',
      });
    });

    const runs = (await stub.runs()).filter((entry) =>
      entry.startsWith('memo:')
    );

    expect(runs).toEqual([
      'memo:compute:1:ctx-ok',
      'memo:flaky:1',
      'memo:caught:FlakyError',
      'memo:flaky:2',
    ]);
  });

  it('runs attempts in root spans detached from layer construction', async () => {
    const stub = effectStub();

    await stub.checkSpan('span-1');

    await waitFor(async () => {
      expect(await stub.checkSpanResult('span-1')).toEqual({
        status: 'completed',
        result: {
          name: 'durability.operation.checkSpan',
          hasParent: false,
        },
      });
    });
  });

  it('narrows DuplicateCall and DuplicatePayload reasons with Effect.catchReason', async () => {
    const stub = effectStub();

    expect(await stub.duplicateReasons('dup-1')).toEqual({
      call: 'Durable call "dup-1" already belongs to operation "double", not "flaky"',
      payload:
        'Durable call "dup-1" for operation "double" was registered with a different payload',
      isRetryable: false,
    });
  });

  it('purges completed records using DateTime.Utc timestamps', async () => {
    const stub = effectStub();

    await stub.double('purge-1', 5);

    await waitFor(async () => {
      expect(await stub.doubleResult('purge-1')).toEqual({
        status: 'completed',
        result: 10,
      });
    });

    const removed = await stub.purgeOpsBefore(Date.now() + 60_000);
    expect(removed).toBe(1);
    expect(await stub.doubleResult('purge-1')).toEqual({ status: 'not_found' });
  });
});

describe('Alarms in workerd', () => {
  it('runs named alarms with services, stops on non-retryable errors, and interrupts on timeout', async () => {
    const stub = effectStub();

    await stub.scheduleAlarm('record', Date.now());
    await stub.scheduleAlarm('fatal', Date.now());
    await stub.scheduleAlarm('hang', Date.now());

    await waitFor(async () => {
      const runs = await stub.runs();
      expect(runs).toContain('alarm:record:1:alarm:record');
      expect(runs).toContain('lifecycle:alarm:attempt_settled');
    });

    await waitFor(async () => {
      expect(await alarmRow(stub, 'fatal')).toEqual({
        status: 'failed',
        attempt: 1,
        last_error_name: 'FatalError',
      });
    });

    await waitFor(async () => {
      const runs = (await stub.runs()).filter((entry) =>
        entry.startsWith('alarm:hang:')
      );

      expect(runs).toEqual([
        'alarm:hang:acquired',
        'alarm:hang:interrupted',
        'alarm:hang:released',
      ]);
      expect(await alarmRow(stub, 'hang')).toEqual({
        status: 'failed',
        attempt: 1,
        last_error_name: 'DurableAlarmTimeoutError',
      });
    });
  });

  it('cancels a pending or running alarm via the cancel Effect property', async () => {
    const stub = effectStub();

    await stub.scheduleAlarm('slow', Date.now() + 5_000);
    expect(await stub.cancelSlowAlarm()).toBe(true);
    expect(await stub.cancelSlowAlarm()).toBe(false);
  });

  it('runs recurring Alarms.every handlers when activity is raised', async () => {
    const stub = effectStub();

    await stub.activateHeartbeat();

    await waitFor(async () => {
      const beats = (await stub.runs()).filter(
        (entry) => entry === 'alarm:heartbeat:active'
      );

      expect(beats.length).toBeGreaterThanOrEqual(2);
    });
  });
});

describe('Socket in workerd', () => {
  it('connects with durability/client, decodes direct Effect Schema and Standard Schema inputs, captures metadata, and broadcasts events', async () => {
    const objectId = crypto.randomUUID();

    const client = new DurabilitySocketClient<EffectSocketTestObject['socket']>(
      {
        url: (id) => `ws://example.com/ws?id=${id}`,
        webSocket: TestWebSocket,
      }
    );

    const conn = client.connect(objectId);
    const notes: string[] = [];

    const resynced = new Promise<void>((resolve) => {
      conn.on.resync(() => resolve());
    });

    conn.on.note(({ text }) => {
      notes.push(text);
    });

    await resynced;

    expect(await conn.rpc.echo({ text: 'hello' })).toBe('srv:alice:hello');
    expect(await conn.rpc.doubleFromString('21')).toBe(42);
    expect(await conn.rpc.usesThis()).toBe(true);
    expect(await conn.rpc.findTodo({ id: 'known' })).toEqual({
      id: 'known',
      title: 'Write tests',
    });

    const missing = conn.rpc.findTodo({ id: 'missing' });
    await expect(missing).rejects.toBeInstanceOf(SocketRemoteError);
    await expect(missing).rejects.toMatchObject({
      name: 'TodoNotFound',
      message: 'Todo missing not found',
    });

    const stub = env.EFFECT_SOCKET_TEST.get(
      env.EFFECT_SOCKET_TEST.idFromName(objectId)
    );

    await stub.emitNote('broadcast-1');

    await waitFor(async () => {
      expect(notes).toEqual(['broadcast-1']);
    });

    conn.close();
  });
});
