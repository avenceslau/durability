type State = 'queued' | 'running' | 'complete' | 'timeout' | 'interrupted';

const maxTicks = 3;

let limit = 0;
let rows: State[] = [];
let handlers: number[] = [];
let starts: number[] = [];

function start(tick: number) {
  rows[tick] = 'running';
  handlers.push(tick);
  starts.push(tick);
}

export function configure(slots: 1 | 2) {
  if (limit === 0) {
    limit = slots;
  }
}

export function recordTick() {
  if (limit === 0 || rows.length === maxTicks) {
    return;
  }

  if (handlers.length >= limit || rows.includes('queued')) {
    rows.push('queued');

    return;
  }

  start(rows.length);
}

export function dispatch() {
  const oldest = rows.indexOf('queued');

  if (oldest >= 0 && handlers.length < limit) {
    start(oldest);
  }
}

export function timeout(tick: 0 | 1 | 2) {
  if (rows[tick] === 'running') {
    rows[tick] = 'timeout';
  }
}

export function settle(tick: 0 | 1 | 2) {
  if (!handlers.includes(tick)) {
    return;
  }

  handlers = handlers.filter((time) => time !== tick);

  if (rows[tick] === 'running') {
    rows[tick] = 'complete';
  }
}

export function recover() {
  handlers = [];
  rows = rows.map((state) => (state === 'running' ? 'interrupted' : state));
}

export function boundedOverlap() {
  return (
    handlers.length <= limit &&
    rows.every(
      (state, index) => state !== 'running' || handlers.includes(index)
    )
  );
}

export function orderedSingleAttempts() {
  return (
    starts.every((tick, index) => tick === index) &&
    rows.every((state, index) =>
      index < starts.length ? state !== 'queued' : state === 'queued'
    )
  );
}
