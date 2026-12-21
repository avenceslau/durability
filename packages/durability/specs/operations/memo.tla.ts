type Attempt = 1 | 2;

type Reply = 'rejected' | 'started' | Attempt;

let owner: Attempt = 1;
let timedOut = false;
let savedBy: 0 | Attempt = 0;
let running = { 1: false, 2: false };
let invalidReply = false;
let invalidSave = false;

export function timeout() {
  if (owner === 1) {
    timedOut = true;
  }
}

export function claimRetry() {
  if (timedOut) {
    owner = 2;
  }
}

function lookup(caller: Attempt): Reply {
  if (caller !== owner) {
    return 'rejected';
  }

  if (savedBy !== 0) {
    return savedBy;
  }

  return running[caller] ? 'rejected' : 'started';
}

export function memoize(caller: Attempt) {
  if (caller > owner) {
    return;
  }

  const reply = lookup(caller);

  if (caller < owner || running[caller]) {
    invalidReply = reply !== 'rejected';
  } else {
    invalidReply = reply !== (savedBy || 'started');
  }

  if (reply === 'started') {
    running[caller] = true;
  }
}

export function finishCallback(caller: Attempt) {
  if (!running[caller]) {
    return;
  }

  running[caller] = false;

  const previous = savedBy;

  if (caller === owner) {
    savedBy = caller;
  }

  invalidSave = savedBy !== (caller < owner ? previous : caller);
}

export function onlyOwnerCanReadStartOrSave() {
  return !invalidReply && !invalidSave;
}
