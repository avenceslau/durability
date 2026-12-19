let first = 'pending';
let second = 'pending';
let closed = false;
let firstResult = '';
let secondResult = '';

export function complete(firstWrite: boolean, success: boolean) {
  if (closed) {
    return;
  }

  if (firstWrite && first === 'pending') {
    first = success ? 'stored' : 'error A';
  }

  if (!firstWrite && second === 'pending') {
    second = success ? 'stored' : 'error B';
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

function correctResult(write: string, result: string) {
  if (write === 'stored') {
    return result === 'ack';
  }

  return result === (write === 'pending' ? 'timeout' : write);
}

export function independentResults() {
  return (
    !closed ||
    (correctResult(first, firstResult) && correctResult(second, secondResult))
  );
}
