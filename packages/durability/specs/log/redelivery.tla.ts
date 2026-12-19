let hot = 1;
let from = 0;
let reading = false;
let delivered = false;
let records: number[] = [];

export function readCold() {
  if (from < hot && !delivered) {
    reading = true;
  }
}

export function flush() {
  if (hot < 3) {
    hot++;
  }
}

export function resume() {
  if (!reading) {
    return;
  }

  reading = false;
  records.push(from);
  from++;

  if (from === 3) {
    delivered = true;
  }
}

export function readHot() {
  if (from >= hot && !delivered && !reading) {
    for (let offset = hot; offset < 3; offset++) {
      records.push(offset);
    }

    delivered = true;
  }
}

export function wholeRange() {
  return (
    !delivered ||
    (records.length === 3 && records.every((offset, index) => offset === index))
  );
}
