import type { OutboxLifecycleEntity, OutboxMode } from '../shared/lifecycle.js';

/** The newest staged version of one key, handed to `publish`. */
export type OutboxEntry<Value> = {
  key: string;
  /** Monotonic across the whole Durable Object; newer stages are larger. */
  version: number;
  value: Value;
  /** One-based publication attempt for this version. */
  attempt: number;
  stagedAt: number;
  /**
   * Keeps this entry pending instead of acknowledging it when `publish`
   * returns. Only callable while `publish` is running.
   */
  retry(delayMs?: number): void;
};

/** One entry of a channel in queue mode, handed to `deliver`. */
export type QueuedOutboxEntry<Value> = {
  /** The key the entry was staged under; the receiver deduplicates on it. */
  key: string;
  value: Value;
  /**
   * One-based: the failed attempts recorded for the entry, plus one. Starting
   * an attempt writes nothing, so an attempt cut short by an eviction repeats
   * its number.
   */
  attempt: number;
  stagedAt: number;
  /**
   * Aborted when the attempt times out, and with a `DurabilityDestroyedError`
   * when the scheduler destroys the object and stops waiting for it.
   */
  signal: AbortSignal;
};

export type Staging = {
  key: string;
  /** The value's version in replace mode, the entry's position in queue mode. */
  generation: number;
  /**
   * The stored row's `generation_id`, random for each write. A rolled-back
   * stage also rolls back what picks `generation`, so the next stage can
   * reuse it; only this tells which of the two committed.
   */
  generationId: string;
  stagedAt: number;
  /** False when queue mode still held the key and the call wrote nothing. */
  isNew: boolean;
};

export const entityOf = (
  mode: OutboxMode,
  channel: string,
  staged: Pick<Staging, 'key' | 'generation'>
): OutboxLifecycleEntity => ({
  entityKind: 'outbox_entry',
  mode,
  channel,
  id: staged.key,
  generation: String(staged.generation),
});
