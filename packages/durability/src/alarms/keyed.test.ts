import { describe, expect, it, vi } from 'vitest';
import { DurabilityAlarms } from '../index';
import { DurabilityKeyedAlarms, DurabilityTracker } from '../experimental';
import { contextFor, FakeStorage } from '../test-fakes';

describe('keyed alarms', () => {
  it('replaces one key and cancels another without touching a named alarm', async () => {
    const context = contextFor(new FakeStorage());
    const tick = vi.fn();
    const named = new DurabilityAlarms({ context, handlers: { tick } });
    const run = vi.fn();

    const reminders = new DurabilityKeyedAlarms<number>({
      context,
      channel: 'reminders',
      run,
    });

    const tracker = new DurabilityTracker({ sources: { reminders } });

    await named.tick(0);
    await reminders.schedule('tick', 0, 1);
    const old = await tracker.get('reminders', 'tick');
    await reminders.schedule('tick', 0, 2);
    expect(await old?.get()).toEqual({ status: 'not_found' });
    await reminders.schedule('second', 0, 3);
    await expect(reminders.cancel('second')).resolves.toBe(true);
    await expect(reminders.schedule('tick', 0, Infinity)).rejects.toThrow(
      /Invalid JSON value/
    );

    await named.alarm();
    expect(tick).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: 'tick', payload: 2, attempt: 1 })
    );
    expect((await tracker.records()).records).toEqual([]);
  });

  it('keeps a replacement made during execution and gives it fresh memos', async () => {
    const consumed: string[] = [];

    const reminders = new DurabilityKeyedAlarms<string>({
      context: contextFor(new FakeStorage()),
      channel: 'reminders',
      run: async ({ key, memoize, payload }) => {
        consumed.push(await memoize('read', () => payload));

        if (payload === 'first') {
          await reminders.schedule(key, 0, 'next');
        }
      },
    });

    await reminders.schedule('constructor', 0, 'first');
    await reminders.alarm();
    await reminders.alarm();
    expect(consumed).toEqual(['first', 'next']);
  });

  it('refuses to roll back the payload column until keyed alarms are gone', async () => {
    const context = contextFor(new FakeStorage());

    const reminders = new DurabilityKeyedAlarms<null>({
      context,
      channel: 'reminders',
      run: () => undefined,
    });

    await reminders.schedule('one', Date.now() + 60_000, null);
    const previous = 'durability_0028_alarms_drop_channel_pending_index';
    expect(() => DurabilityAlarms.migrate(context, previous)).toThrow(
      /cannot_downgrade_keyed_alarms/
    );
    await expect(reminders.cancel('one')).resolves.toBe(true);
    expect(DurabilityAlarms.migrate(context, previous).rolledBack).toEqual([
      'durability_0040_alarms_payload',
    ]);
  });
});
