import { expect, it } from 'vitest';
import * as v from 'valibot';
import { blockedKeys } from '../src/handoff';
import { targetInputSchema, type PartitionSample } from '../src/model';

const layout = { epoch: 1, count: 2 };

const target = {
  ...v.parse(targetInputSchema, {
    destination: { type: 'service', binding: 'SINK' },
    perKeyHandoff: true,
  }),
  addedAt: 10,
  deliverFromEpoch: 1,
};

function sample(index: number, hashes: number[]): PartitionSample {
  return {
    queue: 'orders',
    epoch: 1,
    index,
    sequence: 2,
    at: 20,
    accepted: hashes.length,
    rejected: 0,
    withoutTarget: 0,
    accepting: false,
    targets: {
      sink: {
        settled: 0,
        inFlight: 0,
        retries: hashes.length,
        deadLettered: 0,
        handoff: { addedAt: 10, hashes },
      },
    },
  };
}

it('unblocks each key only after its predecessor leaves the pending set', () => {
  const left = sample(0, [11, 12]);
  const right = sample(1, [5]);
  expect(blockedKeys(layout, [left, right], 'sink', target)).toEqual([5, 11, 12]);
  left.targets.sink!.settled = 1;
  left.targets.sink!.handoff!.hashes = [12];
  expect(blockedKeys(layout, [left, right], 'sink', target)).toEqual([5, 12]);
});

it('refuses partial, stale, still-writable and unscanned predecessors', () => {
  const left = sample(0, [1]);
  const right = sample(1, [2]);
  const check = (samples: PartitionSample[]) => blockedKeys(layout, samples, 'sink', target);
  expect(check([left])).toBeNull();
  expect(check([left, left])).toBeNull();
  expect(check([left, { ...right, epoch: 2 }])).toBeNull();
  expect(check([left, { ...right, accepting: true }])).toBeNull();
  expect(check([left, { ...right, targets: {} }])).toBeNull();
  right.targets.sink!.handoff = { addedAt: 9, hashes: [2] };
  expect(check([left, right])).toBeNull();
  right.targets.sink!.handoff = { addedAt: 10, hashes: [] };
  expect(check([left, right])).toBeNull();
  delete right.targets.sink!.handoff;
  expect(check([left, right])).toBeNull();
});

it('falls back to the epoch barrier instead of truncating the union', () => {
  const left = sample(0, Array.from({ length: 128 }, (_, n) => n));
  expect(blockedKeys(layout, [left, sample(1, [])], 'sink', target)).toHaveLength(128);
  expect(blockedKeys(layout, [left, sample(1, [128])], 'sink', target)).toBeNull();
});
