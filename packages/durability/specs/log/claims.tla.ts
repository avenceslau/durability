let owner = 0;
let reading = [false, false];
let expired = false;
let attempts = 1;
let returned: number[] = [];
let fenced = false;

export function claim() {
  if (owner < reading.length && (owner === 0 || expired)) {
    if (reading[0]) {
      fenced = true;
    }

    owner++;
    reading[owner - 1] = true;
    expired = false;
  }
}

export function expire() {
  if (owner > 0) {
    expired = true;
  }
}

export function finish(batch: 1 | 2, readSucceeded: boolean) {
  if (!reading[batch - 1]) {
    return;
  }

  reading[batch - 1] = false;

  if (batch !== owner) {
    return;
  }

  if (!readSucceeded) {
    expired = true;

    return;
  }

  attempts++;
  expired = false;
  returned.push(batch);
}

export function noSupersededDelivery() {
  return !fenced || !returned.includes(1);
}

export function onlyCountDeliveries() {
  return attempts === 1 + returned.length;
}
