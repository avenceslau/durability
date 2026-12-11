import { exports as workerExports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const namespace = workerExports.SplitShardObject;

describe('DurabilityShard in workerd', () => {
  it('splits pending calls and reconciles named alarms across two SQLite Durable Objects', async () => {
    const left = namespace.getByName(`left-${crypto.randomUUID()}`);
    const right = namespace.getByName(`right-${crypto.randomUUID()}`);
    const ttlDeadline = Date.now() + 90_000;

    await left.putItem('a', null);
    await left.putItem('z', ttlDeadline);
    await left.enqueueItemJob('job-a', 'a');
    await left.enqueueItemJob('job-z', 'z');

    const { items, slice } = await left.beginAndExport('split-1', 'm');

    expect(slice.calls.map((c) => c.id)).toEqual(['job-z']);

    const claimedByRight = await right.importSplit(
      'split-1',
      'm',
      items,
      slice
    );

    expect(claimedByRight.callKeys).toEqual([
      { channel: 'default', id: 'job-z' },
    ]);

    await left.commitSplit('split-1', 'm', claimedByRight);

    expect(await left.inspect()).toEqual({
      items: [{ id: 'a', expires_at: null }],
      calls: [{ id: 'job-a' }],
      alarms: [],
    });

    expect(await right.inspect()).toEqual({
      items: [{ id: 'z', expires_at: ttlDeadline }],
      calls: [{ id: 'job-z' }],
      alarms: [{ name: 'reapTtl', scheduled_at: ttlDeadline }],
    });

    expect(await right.alarmAt()).not.toBeNull();
  });
});
