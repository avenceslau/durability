// A timed-out handler keeps its slot, not the recorded outcome. A failure
// advances the stored attempt before the old callback releases its hold.
export const isHeld = (
  row: { scheduled_time: number; attempt: number },
  active: ReadonlyMap<number, 'running' | 'settled'>,
  delivering: ReadonlyMap<number, number>
): boolean =>
  active.get(row.scheduled_time) === 'running' ||
  delivering.get(row.scheduled_time) === row.attempt + 1;
