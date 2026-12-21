let timedOut = false;
let returned = false;
let first = 'open';
let second = 'open';

export function timeout() {
  if (!returned && !timedOut) {
    timedOut = true;
    first = 'writing';
  }
}

export function consumerReturns() {
  if (returned) {
    return;
  }

  returned = true;

  if (timedOut) {
    return;
  }

  if (first === 'open') {
    first = 'acked';
  }

  if (second === 'open') {
    second = 'acked';
  }
}

export function finishFirstHandoff() {
  if (first === 'writing') {
    first = 'terminal';

    if (second === 'open') {
      second = 'writing';
    }
  }
}

export function finishSecondHandoff() {
  if (second === 'writing') {
    second = 'terminal';
  }
}

export function timeoutNeverAutoAcks() {
  return !timedOut || (first !== 'acked' && second !== 'acked');
}

export function successfulReturnAcksBoth() {
  return !returned || timedOut || (first === 'acked' && second === 'acked');
}
