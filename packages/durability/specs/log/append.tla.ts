const maxRecordsPerChannel = 3;
const splitPayloadBytes = 3;

type Row = {
  key: number;
  offset: number;
  bytes: number;
};

let next = [0, 0];
let bytes = [0, 0];
let hot: Row[][] = [[], []];
let removed = [0, 0];
let history: number[][] = [[], []];
let hasWrongOffset = false;

export function append(channel: 0 | 1, first: 0 | 1, second: 0 | 1) {
  const rows = hot[channel]!;
  const keys = [first, second];
  const fresh = keys.filter((key) => !rows.some((row) => row.key === key));
  const distinct = [...new Set(fresh)];
  const start = next[channel]!;

  if (start + distinct.length > maxRecordsPerChannel) {
    return;
  }

  next[channel] = start + distinct.length;

  for (const [index, key] of distinct.entries()) {
    const size = key === 0 ? 1 : splitPayloadBytes;
    rows.push({ key, offset: start + index, bytes: size });
    bytes[channel] = bytes[channel]! + size;
  }

  const offsets = keys.map(
    (key) => rows.find((row) => row.key === key)!.offset
  );

  const log = history[channel]!;

  for (const [index, key] of keys.entries()) {
    let expected = log.indexOf(key, removed[channel]);

    if (expected < 0) {
      expected = log.length;
      log.push(key);
    }

    if (offsets[index] !== expected) {
      hasWrongOffset = true;
    }
  }
}

export function removeOldest(channel: 0 | 1) {
  const row = hot[channel]!.shift();

  if (row) {
    bytes[channel] = bytes[channel]! - row.bytes;
    removed[channel] = removed[channel]! + 1;
  }
}

export function contiguousAndUnique() {
  return (
    !hasWrongOffset &&
    hot.every(
      (rows, channel) =>
        next[channel] === history[channel]!.length &&
        next[channel] === removed[channel]! + rows.length &&
        rows.every((row, index) => row.offset === removed[channel]! + index) &&
        new Set(rows.map((row) => row.key)).size === rows.length
    )
  );
}

export function exactBytes() {
  return hot.every(
    (rows, channel) =>
      bytes[channel] ===
      rows.reduce(
        (total, row) => total + (row.key === 0 ? 1 : splitPayloadBytes),
        0
      )
  );
}
