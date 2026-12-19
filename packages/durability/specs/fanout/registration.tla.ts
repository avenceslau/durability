import { isNonEmptyString } from '../../src/predicates.ts';

let generation = 0;
let payload = '';
let recipients = '';
let remaining = 0;
let consumer = false;
let archive = false;
let acceptedPayload = '';
let acceptedTargets = '';
let consumerDone = false;
let archiveDone = false;
let prefixCommitted = false;
let expectedAcceptance = false;
let staleRelease = false;

export function enqueue(
  id: '' | 'job',
  body: 'x' | 'y',
  targets: 'both' | 'consumer' | 'archive'
) {
  if (prefixCommitted) {
    return;
  }

  const active = remaining !== 0;

  if (!active && generation === 2) {
    return;
  }

  expectedAcceptance =
    id !== '' &&
    (!active || (body === acceptedPayload && targets === acceptedTargets));

  if (!isNonEmptyString(id)) {
    return;
  }

  // The first entry has a fresh key. A conflict at the second rolls it back.
  prefixCommitted = true;

  if (active && (payload !== body || recipients !== targets)) {
    prefixCommitted = false;

    return;
  }

  if (active) {
    return;
  }

  generation++;
  payload = body;
  recipients = targets;
  consumer = targets !== 'archive';
  archive = targets !== 'consumer';
  remaining = targets === 'both' ? 2 : 1;

  acceptedPayload = body;
  acceptedTargets = targets;
  consumerDone = false;
  archiveDone = false;
}

export function settlePrefix() {
  prefixCommitted = false;
  expectedAcceptance = false;
}

export function settle(target: 'consumer' | 'archive', owner: 1 | 2) {
  if (generation !== owner) {
    return;
  }

  if (target === 'consumer') {
    if (!consumer) {
      return;
    }

    consumer = false;
    consumerDone = true;
  } else {
    if (!archive) {
      return;
    }

    archive = false;
    archiveDone = true;
  }

  staleRelease = owner !== generation;
  remaining--;

  if (remaining === 0) {
    payload = '';
    recipients = '';
  }
}

export function atomicAcceptance() {
  return prefixCommitted === expectedAcceptance;
}

export function exactManifest() {
  if (staleRelease || remaining !== (consumer ? 1 : 0) + (archive ? 1 : 0)) {
    return false;
  }

  if (remaining === 0) {
    return payload === '' && recipients === '';
  }

  return payload === acceptedPayload && recipients === acceptedTargets;
}

export function onlyOutstandingRecipients() {
  if (generation === 0) {
    return !consumer && !archive;
  }

  return (
    consumer === (acceptedTargets !== 'archive' && !consumerDone) &&
    archive === (acceptedTargets !== 'consumer' && !archiveDone)
  );
}
