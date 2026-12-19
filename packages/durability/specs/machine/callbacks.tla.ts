import { isCurrentSender } from '../../src/machine/runtime/sender.ts';

const replacementChild = 2;
const restoredExecution = 2;
const restoredChild = 3;

let execution = 1;
let child = 1;
let running = 1;
let queued = 0;
let queuedExecution = 0;
let stale = false;
let currentReplyWasLost = false;

export function enqueue(): void {
  if (running !== 0 && queued === 0) {
    queued = running;
    queuedExecution = execution;
  }
}

export function reenter(): void {
  if (child === 1) {
    child = replacementChild;
  }
}

export function leave(): void {
  child = 0;
}

export function confirm(): void {
  running = child;
}

export function reload(): void {
  if (execution === 1 && child !== 0) {
    execution = restoredExecution;
    running = 0;
    child = restoredChild;
  }
}

export function deliver(): void {
  if (queued === 0) {
    return;
  }

  const actors = [
    undefined,
    { id: 'watch', address: 'root/watch' },
    { id: 'watch', address: 'root/watch' },
    { id: 'watch', address: 'root/watch' },
  ];

  const sender = actors[queued];
  const children = { watch: actors[child] };

  const accepted =
    queuedExecution === execution && isCurrentSender(sender, 'root', children);

  if (accepted && queued !== child) {
    stale = true;
  }

  if (!accepted && queued === child) {
    currentReplyWasLost = true;
  }

  queued = 0;
}

export function noLateReply(): boolean {
  return !stale;
}

export function currentReplyAccepted(): boolean {
  return !currentReplyWasLost;
}
