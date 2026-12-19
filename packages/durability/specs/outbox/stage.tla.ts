type Value = 'existing' | 'inner' | 'other' | 'outer';

let rows: Value[] = [];
let nestedRows: Value[] = [];
let lastInsert = 0;
let beforeSerialization = 0;
let serializing = false;
let position = 0;
let finished = false;

function heldPosition() {
  return rows.findIndex((value) => value !== 'other') + 1;
}

export function seed() {
  if (!serializing && position === 0 && rows.length === 0) {
    rows.push('existing');
    lastInsert++;
  }
}

export function stage() {
  if (serializing || position !== 0) {
    return;
  }

  position = heldPosition();

  if (position === 0) {
    beforeSerialization = lastInsert;
    serializing = true;
  } else {
    finished = true;
  }
}

export function getter(value: 'inner' | 'other', rollback: boolean) {
  if (!serializing || lastInsert === 2 || rows.includes(value)) {
    return;
  }

  lastInsert++;

  if (!rollback) {
    rows.push(value);
  }
}

export function finish() {
  if (!serializing) {
    return;
  }

  nestedRows = [...rows];
  serializing = false;
  finished = true;

  if (lastInsert !== beforeSerialization) {
    position = heldPosition();
  }

  if (position === 0) {
    rows.push('outer');
    position = rows.length;
  }
}

export function skipsDuplicateValue() {
  return !rows.includes('existing') || !serializing;
}

export function firstInsertionWins() {
  const values = rows.filter((value) => value !== 'other');

  return (
    nestedRows.every((value, index) => rows[index] === value) &&
    values.length <= 1 &&
    (!rows.includes('outer') || position === rows.length) &&
    (!finished || (values.length === 1 && rows[position - 1] === values[0]))
  );
}
