// The run owns its first delivery until the outcome commits. A failure
// advances the stored attempt before the old callback releases its hold.
export const isHeld = (
  row: { scheduled_time: number; attempt: number },
  active: ReadonlySet<number>,
  delivering: ReadonlyMap<number, number>
): boolean =>
  (row.attempt === 0 && active.has(row.scheduled_time)) ||
  delivering.get(row.scheduled_time) === row.attempt + 1;
