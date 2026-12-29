import { env } from 'cloudflare:workers';
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { DurabilityAlarms, every } from '../../src';
import type { NamedAlarmTestObject } from './worker';

declare global {
  namespace Cloudflare {
    interface Env {
      ALARM_TEST: DurableObjectNamespace<NamedAlarmTestObject>;
    }
  }
}

const waitFor = async (
  assertion: () => Promise<void>,
  remaining = 20
): Promise<void> => {
  try {
    await assertion();
  } catch (error) {
    if (remaining === 0) {
      throw error;
    }

    await scheduler.wait(5);
    await waitFor(assertion, remaining - 1);
  }
};

describe('durability in workerd', () => {
  it('lets a running handler cancel its replacement without aborting itself', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await runInDurableObject(stub, async (_, context) => {
      let cancelled = false;
      let aborted: boolean | undefined;

      const alarms = new DurabilityAlarms({
        context,
        channel: 'replacement',
        handlers: {
          tick: async ({ signal }): Promise<void> => {
            await alarms.tick(Date.now() + 60_000);
            cancelled = await alarms.tick.cancel();
            aborted = signal.aborted;
          },
        },
      });

      await alarms.tick(Date.now());
      await alarms.alarm();
      expect(cancelled).toBe(true);
      expect(aborted).toBe(false);
      await expect(alarms.tick.cancel()).resolves.toBe(false);
    });
  });

  it('does not commit an overflowing successor after success', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await runInDurableObject(stub, async (_, context) => {
      let runs = 0;

      const alarms = new DurabilityAlarms({
        context,
        channel: 'overflow',
        handlers: {
          tick: every(Number.MAX_SAFE_INTEGER, () => {
            runs += 1;
          }),
        },
      });

      await alarms.tick(Date.now());
      await alarms.alarm();
      expect(runs).toBe(1);
      await expect(alarms.tick.cancel()).resolves.toBe(false);
      expect(await context.storage.getAlarm()).toBeNull();
    });
  });

  it('starts a nearby named alarm at its scheduled time', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    const scheduledTime = Date.now() + 50;

    await stub.scheduleNearby(scheduledTime);

    await waitFor(async () => {
      expect(await stub.getNearbyRecorded()).toEqual({
        attempt: 1,
        idempotencyKey: expect.stringMatching(/^durability-alarm:v1:/),
        scheduledTime,
      });
    });
  });

  it.each(['cancels', 'postpones'])(
    'runs a nearby named alarm on time when a transaction that %s it rolls back',
    async (change) => {
      const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
      await runInDurableObject(stub, async (_, context) => {
        const ranAt: number[] = [];

        const alarms = new DurabilityAlarms({
          context,
          channel: 'rolled-back',
          handlers: {
            remind: async () => {
              ranAt.push(Date.now());
            },
          },
        });

        const due = Date.now() + 100;
        await alarms.remind(due);

        await expect(
          context.storage.transaction(async () => {
            await (change === 'cancels'
              ? alarms.remind.cancel()
              : alarms.remind(due + 3_600_000));
            throw new Error('caller failed');
          })
        ).rejects.toThrow('caller failed');

        await vi.waitFor(() => expect(ranAt).toHaveLength(1), 3_000);
        expect(ranAt[0]! - due).toBeLessThan(500);
      });
    }
  );

  it('recovers a timer-driven named alarm after eviction', async () => {
    const id = env.ALARM_TEST.newUniqueId();
    const stub = env.ALARM_TEST.get(id);
    const scheduledTime = Date.now() + 50;

    await stub.scheduleNearbyCrash(scheduledTime);
    await waitFor(async () => {
      expect(await stub.getNearbyCrashRecorded()).toEqual([
        {
          attempt: 1,
          idempotencyKey: expect.stringMatching(/^durability-alarm:v1:/),
          scheduledTime,
        },
      ]);
    });

    await evictDurableObject(stub);
    const recovered = env.ALARM_TEST.get(id);
    await scheduler.wait(550);
    await runDurableObjectAlarm(recovered);

    await waitFor(async () => {
      expect(
        (await recovered.getNearbyCrashRecorded())?.map(
          ({ attempt }) => attempt
        )
      ).toEqual([1, 2]);
    });
    const attempts = await recovered.getNearbyCrashRecorded();
    expect(attempts?.[1]?.idempotencyKey).toBe(attempts?.[0]?.idempotencyKey);
    expect(await runDurableObjectAlarm(recovered)).toBe(false);
  });

  it('retries a named alarm with the same idempotency key after eviction', async () => {
    const id = env.ALARM_TEST.newUniqueId();
    const stub = env.ALARM_TEST.get(id);

    // Advance only the scheduler's clock. Workerd's physical alarms stay in the future.
    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      const scheduledTime = Date.now() + 60_000;
      await runInDurableObject(stub, async (instance, { storage }) => {
        await instance.scheduleCleanup(scheduledTime);
        expect(await storage.getAlarm()).toBeGreaterThanOrEqual(scheduledTime);
      });

      vi.setSystemTime(scheduledTime);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await stub.getRecorded()).toEqual([
        {
          attempt: 1,
          idempotencyKey: expect.stringMatching(/^durability-alarm:v1:/),
          scheduledTime,
        },
      ]);

      await evictDurableObject(stub);
      const recovered = env.ALARM_TEST.get(id);

      const retryTime = await runInDurableObject(recovered, (_, { storage }) =>
        storage.getAlarm()
      );

      if (retryTime === null) {
        throw new Error('Expected the cleanup retry alarm to survive eviction');
      }

      expect(retryTime).toBeGreaterThan(scheduledTime);
      vi.setSystemTime(retryTime);
      expect(await runDurableObjectAlarm(recovered)).toBe(true);

      const recorded = await recovered.getRecorded();
      expect(recorded?.map(({ attempt }) => attempt)).toEqual([1, 2]);
      expect(recorded?.[1]?.idempotencyKey).toBe(recorded?.[0]?.idempotencyKey);
      expect(await runDurableObjectAlarm(recovered)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not claim maxAttempts plus one after repeated eviction', async () => {
    const id = env.ALARM_TEST.newUniqueId();
    const stub = env.ALARM_TEST.get(id);
    await stub.startCrash();
    await waitFor(async () => {
      expect(await stub.getCrashAttempts()).toEqual([1]);
    });

    await evictDurableObject(stub);
    const second = env.ALARM_TEST.get(id);
    await expect(second.getCrashResult()).resolves.toMatchObject({
      status: 'pending',
      attempt: 1,
    });
    await second.resetCrash();
    await scheduler.wait(10);
    await runDurableObjectAlarm(second);
    await waitFor(async () => {
      expect(await second.getCrashAttempts()).toEqual([1, 2]);
    });
    await waitFor(async () => {
      expect(await second.getCrashResult()).toMatchObject({
        status: 'failed',
        attempt: 2,
      });
    });

    await second.resetCrash();
    await evictDurableObject(second);
    await scheduler.wait(10);
    const exhausted = env.ALARM_TEST.get(id);
    await runDurableObjectAlarm(exhausted);
    await expect(exhausted.getCrashResult()).resolves.toMatchObject({
      status: 'failed',
      attempt: 2,
      error: { name: 'DurableAttemptsExhaustedError' },
    });
    expect(await exhausted.getCrashAttempts()).toEqual([1, 2]);
    expect(await runDurableObjectAlarm(exhausted)).toBe(false);
  });

  it('retries on schedule when a timed-out handler ignores abort', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await stub.startTimeout();
    await waitFor(async () => {
      // The retry may already have run by the first poll.
      expect((await stub.getTimeoutAttempts())?.[0]).toBe(1);
    });
    await scheduler.wait(60);

    await stub.armNow();
    await scheduler.wait(10);
    await runDurableObjectAlarm(stub);
    await waitFor(async () => {
      expect(await stub.getTimeoutAttempts()).toEqual([1, 2]);
    });

    // The first handler settling late starts nothing further.
    await stub.releaseTimeout();
    await scheduler.wait(10);
    expect(await stub.getTimeoutAttempts()).toEqual([1, 2]);
  });

  it('retries operation timeouts by default in workerd', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await stub.startTerminalTimeout();
    await waitFor(async () => {
      expect(await stub.getTerminalTimeoutAttempts()).toEqual([1, 2, 3]);
    });
    await waitFor(async () => {
      expect(await stub.getTerminalTimeoutResult()).toMatchObject({
        status: 'failed',
        attempt: 3,
        error: { name: 'DurableAttemptTimeoutError' },
      });
    });
  });

  it('bounds eager and alarm-driven handlers with shared concurrency', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await stub.startBounded(5);
    await waitFor(async () => {
      expect(await stub.getBoundedState()).toEqual({ max: 2, completed: 0 });
    });

    await stub.releaseBounded();
    await waitFor(async () => {
      expect(await stub.getBoundedState()).toEqual({ max: 2, completed: 5 });
    });
  });

  it('protects a reused ID from a purged handler settling late', async () => {
    const stub = env.ALARM_TEST.get(env.ALARM_TEST.newUniqueId());
    await stub.startReuse();
    await waitFor(async () => {
      expect(await stub.getReuseResult()).toMatchObject({
        status: 'pending',
        attempt: 1,
      });
    });

    expect(await stub.purgeAll()).toBe(1);
    await stub.startReuse();
    await waitFor(async () => {
      expect(await stub.getReuseResult()).toEqual({
        status: 'completed',
        result: 'new',
      });
    });

    await stub.releaseReuse();
    await scheduler.wait(1);
    expect(await stub.getReuseResult()).toEqual({
      status: 'completed',
      result: 'new',
    });
  });
});
