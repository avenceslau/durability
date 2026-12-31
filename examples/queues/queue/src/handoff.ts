import { hash } from './layout';
import type { Layout, PartitionSample, PartitionTarget } from './model';

// Keep the topology push bounded, even if a target has millions of retries.
const maxKeys = 128;

export function pendingKeys(sql: SqlStorage, target: string, addedAt: number) {
  const rows = sql
    .exec<{ key: string }>(
      'SELECT DISTINCT key FROM pending WHERE target = ? LIMIT ?',
      target,
      maxKeys + 1
    )
    .toArray();

  if (rows.length > maxKeys) {
    return null;
  }

  // A collision delays an unrelated key; it can never release a blocked one.
  return { addedAt, hashes: rows.map(({ key }) => hash(key)) };
}

export function blockedKeys(
  layout: Layout,
  samples: PartitionSample[],
  name: string,
  target: PartitionTarget
): number[] | null {
  if (samples.length !== layout.count || target.addedAt === undefined) {
    return null;
  }

  const blocked = new Set<number>();
  const covered = new Set<number>();

  for (const sample of samples) {
    if (
      sample.accepting || sample.epoch !== layout.epoch ||
      sample.index < 0 || sample.index >= layout.count || covered.has(sample.index)
    ) {
      return null;
    }

    covered.add(sample.index);

    if (!sample.accepted) {
      continue;
    }

    const progress = sample.targets[name];
    const handoff = progress?.handoff;

    if (
      !handoff || handoff.addedAt !== target.addedAt ||
      (!handoff.hashes.length && progress?.settled !== sample.accepted)
    ) {
      return null;
    }

    for (const value of handoff.hashes) {
      blocked.add(value);
    }

    if (blocked.size > maxKeys) {
      return null;
    }
  }

  return [...blocked].sort((a, b) => a - b);
}
