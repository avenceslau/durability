import { retainedRanges } from '../../src/log/ranges.ts';

let first = 0;
let last = 0;
let missing = 0;
let next = 1;

export function gap(
  start: 0 | 1 | 2,
  end: 0 | 1 | 2 | 3,
  lost: 0 | 1 | 2 | 3,
  resume: 1 | 2 | 3 | 4 | 5
) {
  if (start <= lost && lost <= end && lost < resume) {
    first = start;
    last = end;
    missing = lost;
    next = resume;
  }
}

export function onlyRetainedOffsetsOnce() {
  const ranges = retainedRanges(
    { first_offset: first, last_offset: last },
    missing,
    next
  );

  const actual: number[] = [];
  const expected: number[] = [];

  for (const range of ranges) {
    if (range.first_offset > range.last_offset) {
      return false;
    }

    for (
      let offset = range.first_offset;
      offset <= range.last_offset;
      offset++
    ) {
      actual.push(offset);
    }
  }

  for (let offset = first; offset <= last; offset++) {
    if (offset < missing || offset >= next) {
      expected.push(offset);
    }
  }

  return (
    actual.length === expected.length &&
    actual.every((offset, index) => offset === expected[index])
  );
}
