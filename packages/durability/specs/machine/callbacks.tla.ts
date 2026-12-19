import { isCurrentSender } from '../../src/machine/runtime/sender.ts';

let execution = 1;
let child = 1;
let running = 1;
let queued = 0;
let queuedExecution = 0;
let stale = false;
let lost = false;

export function enqueue(): void {
  if (running !== 0 && queued === 0) {
    queued = running;
    queuedExecution = execution;
  }
}

export function reenter(): void {
  if (child === 1) {
    child = 2;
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
    execution = 2;
    running = 0;
    child = 3;
  }
}

export function deliver(): void {
  if (queued === 0) {
    return;
  }

  const first = { id: 'watch', address: 'root/watch' };
  const second = { id: 'watch', address: 'root/watch' };
  const restored = { id: 'watch', address: 'root/watch' };
  const sender = queued === 1 ? first : queued === 2 ? second : restored;
  const active = child === 1 ? first : child === 2 ? second : restored;
  const children = { watch: child === 0 ? undefined : active };

  const accepted =
    queuedExecution === execution && isCurrentSender(sender, 'root', children);

  if (accepted && queued !== child) {
    stale = true;
  }

  if (!accepted && queued === child) {
    lost = true;
  }

  queued = 0;
}

export function noLateReply(): boolean {
  return !stale;
}

export function currentReplyAccepted(): boolean {
  return !lost;
}
