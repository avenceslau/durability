type Range = {
  first_offset: number;
  last_offset: number;
};

export function retainedRanges(
  range: Range,
  missing: number,
  nextRetained: number
): Range[] {
  const retained: Range[] = [];

  if (range.first_offset < missing) {
    retained.push({
      first_offset: range.first_offset,
      last_offset: missing - 1,
    });
  }

  if (nextRetained <= range.last_offset) {
    retained.push({
      first_offset: nextRetained,
      last_offset: range.last_offset,
    });
  }

  return retained;
}
