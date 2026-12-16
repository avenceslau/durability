import { env } from 'cloudflare:workers';
import { runDurableObjectAlarm } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { ReviewObject } from './worker';

declare global {
  namespace Cloudflare {
    interface Env {
      MACHINE_TEST: DurableObjectNamespace<ReviewObject>;
    }
  }
}

type Stub = DurableObjectStub<ReviewObject>;

const input = { documentId: 'doc-1', reviewers: ['ana', 'li'] };
const noRows = {};

const newStub = () => env.MACHINE_TEST.get(env.MACHINE_TEST.newUniqueId());

/** Resets the object and reports whether the call failed with the reset. */
const reset = (stub: Stub): Promise<boolean> =>
  stub.abort().then(
    () => false,
    () => true
  );

/** Resolves once the review is collecting and its live work runs in this instance. */
const collecting = async (stub: Stub, runs = 1) => {
  await expect.poll(() => stub.status(), { timeout: 5_000 }).toBe('collecting');
  await expect
    .poll(async () => (await stub.seen()).collectRuns, { timeout: 5_000 })
    .toBe(runs);
};

describe(
  'a durable machine composed with an outbox in queue mode in workerd',
  {
    timeout: 30_000,
  },
  () => {
    it('runs the example end to end, writing one row per snapshot, timer or message it changes', async () => {
      const stub = newStub();
      await stub.takeWrites();

      // Entering `inviting`: the snapshot and the staged invitation, and the
      // alarm that backs its delivery.
      expect(await stub.open(input, { shouldHoldInvite: true })).toBe(
        'inviting'
      );
      expect(await stub.takeWrites()).toEqual({ rows: 2, alarmWrites: 1 });
      expect(await stub.storedRows()).toEqual({
        durability_machines: 1,
        durability_machine_timers: 0,
        durability_outbox_queue: 1,
      });

      // The reply: the entry is deleted and `collecting` is entered with its
      // deadline timer, in one commit. The live work is part of the snapshot
      // row, and the alarm armed for the delivery is close enough to adopt it.
      await stub.releaseInvite();
      await collecting(stub);
      expect(await stub.takeWrites()).toEqual({ rows: 3, alarmWrites: 0 });
      expect(await stub.storedRows()).toEqual({
        durability_machines: 1,
        durability_machine_timers: 1,
        durability_outbox_queue: 0,
      });
      expect(await stub.physicalAlarm()).not.toBeNull();

      // The verdict: the final snapshot, the deadline timer deleted, and the
      // outcome staged for the archive.
      expect(await stub.verdict({ approved: true, comments: 3 })).toBe(true);
      await expect
        .poll(() => stub.status(), { timeout: 5_000 })
        .toBe('approved');
      await expect
        .poll(async () => (await stub.seen()).archivedOutcome, {
          timeout: 5_000,
        })
        .toBe('approved');

      // Once the outcome was delivered, destroyOnDone deleted everything,
      // with the alarm.
      await expect
        .poll(() => stub.storedRows(), { timeout: 5_000 })
        .toEqual(noRows);
      expect(await stub.takeWrites()).toEqual({ rows: 4, alarmWrites: 1 });
      expect(await stub.physicalAlarm()).toBeNull();

      // The instance still holds the final snapshot, so it can refuse.
      expect(await stub.withdraw()).toBe(false);
      expect((await stub.seen()).inviteKeys).toHaveLength(1);
    });

    it('delivers a failed message again under the idempotency key of the action that staged it', async () => {
      const stub = newStub();
      await stub.open(input, { inviteFailures: 2 });
      await collecting(stub);

      const { inviteKeys } = await stub.seen();

      expect(inviteKeys).toHaveLength(3);
      expect(new Set(inviteKeys).size).toBe(1);
      expect(inviteKeys[0]).toMatch(/^review:[0-9a-f-]{36}:\d+:\d+$/);
    });

    it('refuses an event the state has no transition for and takes one it has', async () => {
      const stub = newStub();
      await stub.open(input);
      await collecting(stub);

      expect(await stub.withdraw()).toBe(true);
      await expect
        .poll(() => stub.status(), { timeout: 5_000 })
        .toBe('withdrawn');
      expect(await stub.withdraw()).toBe(false);

      // Leaving the state stopped the live work: its late result is dropped.
      expect(await stub.verdict({ approved: true, comments: 0 })).toBe(true);
      await expect
        .poll(() => stub.storedRows(), { timeout: 5_000 })
        .toEqual(noRows);
      expect((await stub.seen()).archivedOutcome).toBe('withdrawn');
    });

    it('has the alarm that holds live work redelivered when the object is reset', async () => {
      const id = env.MACHINE_TEST.newUniqueId();
      const stub = env.MACHINE_TEST.get(id);
      await stub.open(input);
      await collecting(stub);

      // The alarm adopts the live work: its invocation stays open while the
      // work runs.
      await expect
        .poll(async () => (await stub.seen()).alarmRetries, { timeout: 5_000 })
        .toEqual([false]);

      await expect(reset(stub)).resolves.toBe(true);
      const recovered = env.MACHINE_TEST.get(id);

      // The platform delivers the interrupted alarm again, and the new
      // instance starts the live work again in the stored state.
      await expect
        .poll(async () => (await recovered.seen()).alarmRetries, {
          timeout: 20_000,
        })
        .toContain(true);
      expect(await recovered.status()).toBe('collecting');
      expect((await recovered.seen()).collectRuns).toBe(1);
      // A redelivered run arms a new alarm time before anything else.
      expect(await recovered.physicalAlarm()).not.toBeNull();

      expect(await recovered.verdict({ approved: false, comments: 1 })).toBe(
        true
      );
      await expect
        .poll(async () => (await recovered.seen()).archivedOutcome, {
          timeout: 5_000,
        })
        .toBe('rejected');
    });

    it('fires a deadline that passed while the object was gone', async () => {
      const id = env.MACHINE_TEST.newUniqueId();
      const stub = env.MACHINE_TEST.get(id);
      await stub.open(input, { deadlineMs: 1_500 });
      await collecting(stub);

      await expect(reset(stub)).resolves.toBe(true);
      await scheduler.wait(1_600);
      const recovered = env.MACHINE_TEST.get(id);
      await runDurableObjectAlarm(recovered);

      await expect
        .poll(async () => (await recovered.seen()).archivedOutcome, {
          timeout: 5_000,
        })
        .toBe('expired');
      await expect
        .poll(() => recovered.storedRows(), { timeout: 5_000 })
        .toEqual(noRows);
    });

    it("leaves no row and no alarm when the object's own transaction rolls back", async () => {
      const stub = newStub();

      const { alarmBefore, alarmAfter, storedRows } =
        await stub.openAndRollBack(input);

      expect(alarmBefore).toBeNull();
      expect(alarmAfter).toBeNull();
      expect(storedRows).toEqual({
        durability_machines: 0,
        durability_machine_timers: 0,
        durability_outbox_queue: 0,
      });
      expect(await stub.status()).toBeUndefined();
      expect((await stub.seen()).inviteKeys).toEqual([]);

      expect(await stub.open(input)).toBe('inviting');
      await collecting(stub);
    });
  }
);
