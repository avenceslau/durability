let first = 'pending';
let second = 'pending';
let closed = false;
let firstResult = '';
let secondResult = '';

export function complete(isFirstWrite: boolean, writeSucceeded: boolean) {
  if (closed) {
    return;
  }

  if (isFirstWrite && first === 'pending') {
    first = writeSucceeded ? 'stored' : 'error A';
  }

  if (!isFirstWrite && second === 'pending') {
    second = writeSucceeded ? 'stored' : 'error B';
  }
}

export function settleBatch() {
  if (closed) {
    return;
  }

  closed = true;

  firstResult =
    first === 'stored' ? 'ack' : first === 'error A' ? first : 'timeout';
  secondResult =
    second === 'stored' ? 'ack' : second === 'error B' ? second : 'timeout';
}

function correctResult(write: string, settlement: string) {
  if (write === 'stored') {
    return settlement === 'ack';
  }

  return settlement === (write === 'pending' ? 'timeout' : write);
}

export function independentResults() {
  return (
    !closed ||
    (correctResult(first, firstResult) && correctResult(second, secondResult))
  );
}
