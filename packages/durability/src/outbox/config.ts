import { reportFailure, type SerializedError } from '../shared/errors.ts';
import type { LifecycleHook, OutboxMode } from '../shared/lifecycle.ts';
import {
  assertPositiveInteger,
  type DurabilityRetryOptions,
} from '../shared/policy.ts';
import { isFunction } from '../shared/predicates.ts';
import {
  assertChannel,
  defaultChannel,
  type SchedulerAttachment,
} from '../scheduler/index.ts';
import { exponential, jitter } from '../utils.ts';
import type { OutboxEntry, QueuedOutboxEntry } from './entries.ts';

type ReplaceModeOptions<Value> = {
  /**
   * Publishes a batch of the newest pending versions. Returning acknowledges
   * every entry not marked with `retry()`; throwing retries the whole batch.
   * Sinks must be idempotent on `(key, version)` and keep the highest version.
   */
  publish(entries: OutboxEntry<Value>[]): void | Promise<void>;
  /** Defaults to 50. */
  maxBatchSize?: number;
  /**
   * Rounds first publication up to the next multiple of this delay so stages
   * within one window share a batch. Defaults to 0.
   */
  batchDelayMs?: number;
};

type QueueModeOptions<Value, Reply> = {
  /**
   * Delivers one entry. A channel's entries are delivered one at a time, in
   * the order they were staged: the next one waits until this one is
   * delivered or dead-lettered. Returning delivers it; throwing retries it,
   * unless the error is a `NonRetryableError` or the attempt was the last
   * one allowed, which dead-letters it. Delivery is at least once, so the
   * receiver must deduplicate on `entry.key`.
   */
  deliver(entry: QueuedOutboxEntry<Value>): Reply | Promise<Reply>;
  /**
   * Receives the reply of a delivered entry inside the synchronous commit
   * that deletes the entry, so a write made here, such as another helper's
   * synchronous `send`, commits with the settlement or not at all. It must be
   * synchronous. A throw rolls the settlement back: the entry stays, the
   * failure is reported, and the live instance waits 15 seconds before
   * redelivery. Eviction resets this wait.
   *
   * The receiver can get an entry twice, but its reply is applied once: if
   * the object stops between the delivery and this commit, nothing of the
   * reply was written, and the entry is delivered again under the same
   * `entry.key`.
   */
  onDelivered?(entry: QueuedOutboxEntry<Value>, reply: Reply): void;
  /**
   * Receives an entry that failed for good, with its error, inside the
   * commit that deletes it, on the same terms as `onDelivered`. When it is
   * given, a dead-lettered entry is not also reported to the console.
   */
  onDeadLettered?(
    entry: QueuedOutboxEntry<Value>,
    error: SerializedError
  ): void;
};

type Forbidden<Options> = { [Name in keyof Options]?: never };

export type DurabilityOutboxConfig<
  Value,
  Reply = unknown,
> = SchedulerAttachment & {
  /**
   * Stable channel ID. Outboxes on one scheduler share storage, partitioned by
   * channel; each channel has one mode and its own `publish` or `deliver`,
   * and is delivered independently of the others. Defaults to `default`.
   */
  channel?: string;
  /** Maximum duration of one `publish` or `deliver` call. Defaults to 60 seconds. */
  attemptTimeoutMs?: number;
  onLifecycleEvent?: LifecycleHook;
} & (
    | ({
        /**
         * Delivers the newest value of each key: a newer stage replaces an
         * older one that is still pending, and due keys are published in
         * batches. The default.
         */
        mode?: 'replace';
        /** Publication is retried until acknowledged; only the delay is configurable. */
        retries?: Pick<DurabilityRetryOptions, 'delay'>;
      } & ReplaceModeOptions<Value> &
        Forbidden<QueueModeOptions<Value, Reply>>)
    | ({
        /**
         * Delivers every entry, one at a time, in the order the channel's
         * entries were staged. Nothing is merged or replaced.
         */
        mode: 'queue';
        /** Defaults to 5 attempts, with exponential backoff and jitter between them. */
        retries?: DurabilityRetryOptions;
      } & QueueModeOptions<Value, Reply> &
        Forbidden<ReplaceModeOptions<Value>>)
  );

type SharedSettings = {
  channel: string;
  attemptTimeoutMs: number;
  retryDelay(attempt: number, atLeastMs?: number): number;
};

export type ReplaceSettings<Value> = SharedSettings &
  Required<ReplaceModeOptions<Value>> & { mode: 'replace' };

export type QueueSettings<Value, Reply> = SharedSettings & {
  mode: 'queue';
  deliver: QueueModeOptions<Value, Reply>['deliver'];
  onDelivered: NonNullable<
    QueueModeOptions<Value, Reply>['onDelivered']
  > | null;
  onDeadLettered: NonNullable<
    QueueModeOptions<Value, Reply>['onDeadLettered']
  > | null;
  maxAttempts: number;
};

const defaultAttemptTimeoutMs = 60_000;
const defaultMaxBatchSize = 50;
const defaultMaxAttempts = 5;

const retryPolicyFallbackMs = 60_000;

// setTimeout overflows past 2^31 - 1 ms, and it keeps every derived timestamp
// far inside the safe-integer range the storage accepts.
export const maxDelayMs = 2 ** 31 - 1;

const optionsOf = {
  replace: ['publish', 'maxBatchSize', 'batchDelayMs'],
  queue: ['deliver', 'onDelivered', 'onDeadLettered'],
} as const;

const modeOf = (config: { mode?: unknown }): OutboxMode => {
  const mode = config.mode ?? 'replace';

  if (mode !== 'replace' && mode !== 'queue') {
    throw new TypeError('Outbox mode must be "replace" or "queue"');
  }

  return mode;
};

const assertNoOptionOfOtherMode = (
  mode: OutboxMode,
  config: DurabilityOutboxConfig<unknown>,
  retries: DurabilityRetryOptions
): void => {
  const other = mode === 'replace' ? 'queue' : 'replace';

  for (const name of optionsOf[other]) {
    if (config[name] !== undefined) {
      throw new TypeError(`Outbox option ${name} belongs to ${other} mode`);
    }
  }

  if (mode === 'replace' && retries.maxAttempts !== undefined) {
    throw new TypeError(
      'retries.maxAttempts belongs to queue mode; replace mode retries until acknowledged'
    );
  }
};

const attemptTimeoutOf = (config: { attemptTimeoutMs?: number }): number => {
  const attemptTimeoutMs = config.attemptTimeoutMs ?? defaultAttemptTimeoutMs;
  assertPositiveInteger('attemptTimeoutMs', attemptTimeoutMs);

  if (attemptTimeoutMs > maxDelayMs) {
    throw new RangeError(`attemptTimeoutMs must be at most ${maxDelayMs}`);
  }

  return attemptTimeoutMs;
};

// A broken delay policy must not strand the entry: fall back to a fixed delay.
const retryDelayOf =
  (channel: string, retries: DurabilityRetryOptions) =>
  (attempt: number, atLeastMs = 0): number => {
    const policy =
      retries.delay ?? ((failed: number) => jitter(exponential(failed)));

    let delay = retryPolicyFallbackMs;

    try {
      const requested = Math.round(policy(attempt));

      if (
        Number.isSafeInteger(requested) &&
        requested >= 0 &&
        requested <= maxDelayMs
      ) {
        delay = requested;
      }
    } catch (error) {
      reportFailure(
        'durability.outbox.retry_policy_failed',
        { channel },
        error
      );
    }

    return Math.min(Math.max(delay, Math.ceil(atLeastMs)), maxDelayMs);
  };

const replaceSettings = <Value>(
  shared: SharedSettings,
  config: DurabilityOutboxConfig<Value>
): ReplaceSettings<Value> => {
  if (!isFunction(config.publish)) {
    throw new TypeError('Outbox requires a publish function');
  }

  const maxBatchSize = config.maxBatchSize ?? defaultMaxBatchSize;
  assertPositiveInteger('maxBatchSize', maxBatchSize);
  const batchDelayMs = config.batchDelayMs ?? 0;

  if (!Number.isSafeInteger(batchDelayMs) || batchDelayMs < 0) {
    throw new RangeError('batchDelayMs must be a non-negative integer');
  }

  if (batchDelayMs > maxDelayMs) {
    throw new RangeError(`batchDelayMs must be at most ${maxDelayMs}`);
  }

  return {
    ...shared,
    mode: 'replace',
    publish: config.publish,
    maxBatchSize,
    batchDelayMs,
  };
};

const queueSettings = <Value, Reply>(
  shared: SharedSettings,
  config: DurabilityOutboxConfig<Value, Reply>,
  retries: DurabilityRetryOptions
): QueueSettings<Value, Reply> => {
  if (!isFunction(config.deliver)) {
    throw new TypeError('Outbox requires a deliver function for queue mode');
  }

  for (const name of ['onDelivered', 'onDeadLettered'] as const) {
    if (config[name] !== undefined && !isFunction(config[name])) {
      throw new TypeError(`${name} must be a function`);
    }
  }

  const maxAttempts = retries.maxAttempts ?? defaultMaxAttempts;
  assertPositiveInteger('retries.maxAttempts', maxAttempts);

  return {
    ...shared,
    mode: 'queue',
    deliver: config.deliver,
    onDelivered: config.onDelivered ?? null,
    onDeadLettered: config.onDeadLettered ?? null,
    maxAttempts,
  };
};

export const parseConfig = <Value, Reply>(
  config: DurabilityOutboxConfig<Value, Reply>
): ReplaceSettings<Value> | QueueSettings<Value, Reply> => {
  const mode = modeOf(config);
  const channel = assertChannel('Outbox', config.channel ?? defaultChannel);
  const retries: DurabilityRetryOptions = config.retries ?? {};
  assertNoOptionOfOtherMode(mode, config, retries);

  if (retries.delay !== undefined && !isFunction(retries.delay)) {
    throw new TypeError('retries.delay must be a function');
  }

  const shared: SharedSettings = {
    channel,
    attemptTimeoutMs: attemptTimeoutOf(config),
    retryDelay: retryDelayOf(channel, retries),
  };

  return mode === 'queue'
    ? queueSettings(shared, config, retries)
    : replaceSettings(shared, config);
};
