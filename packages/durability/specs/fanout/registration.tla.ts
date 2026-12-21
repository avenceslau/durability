import { isNonEmptyString } from '../../src/shared/predicates.ts';

const maxGenerations = 2;
const configuredTargetCount = 2;

let generation = 0;
let manifestPayload = '';
let recipients = '';
let remaining = 0;
let consumerPending = false;
let archivePending = false;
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

  if (!active && generation === maxGenerations) {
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

  if (active && (manifestPayload !== body || recipients !== targets)) {
    prefixCommitted = false;

    return;
  }

  if (active) {
    return;
  }

  generation++;
  manifestPayload = body;
  recipients = targets;
  consumerPending = targets !== 'archive';
  archivePending = targets !== 'consumer';
  remaining = targets === 'both' ? configuredTargetCount : 1;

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
    if (!consumerPending) {
      return;
    }

    consumerPending = false;
    consumerDone = true;
  } else {
    if (!archivePending) {
      return;
    }

    archivePending = false;
    archiveDone = true;
  }

  staleRelease = owner !== generation;
  remaining--;

  if (remaining === 0) {
    manifestPayload = '';
    recipients = '';
  }
}

export function atomicAcceptance() {
  return prefixCommitted === expectedAcceptance;
}

export function exactManifest() {
  if (
    staleRelease ||
    remaining !== (consumerPending ? 1 : 0) + (archivePending ? 1 : 0)
  ) {
    return false;
  }

  if (remaining === 0) {
    return manifestPayload === '' && recipients === '';
  }

  return manifestPayload === acceptedPayload && recipients === acceptedTargets;
}

export function onlyOutstandingRecipients() {
  if (generation === 0) {
    return !consumerPending && !archivePending;
  }

  return (
    consumerPending === (acceptedTargets !== 'archive' && !consumerDone) &&
    archivePending === (acceptedTargets !== 'consumer' && !archiveDone)
  );
}
