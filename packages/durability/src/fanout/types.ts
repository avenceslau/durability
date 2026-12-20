import type {
  DurabilityLifecycleEvent,
  LifecycleHook,
} from '../shared/lifecycle.js';
import type { RoutingLoad } from '../routing/load.js';
import type { MessageWrite } from './stored-message.js';
import type { DurableMemoize } from '../memoize/index.js';
import type { ExecutionPolicyOptions } from '../shared/policy.js';
import type { SchedulerAttachment } from '../scheduler/index.js';

export type FanoutInput<Body = unknown> = {
  id?: string;
  body: Body;
  /** Defaults to id. Redrive uses the DLQ entry ID to register fresh attempts. */
  deduplicationKey?: string;
};

/** Each target receives its own settlement capability for each message. */
export type DurabilityFanoutMessage<Body = unknown> = {
  id: string;
  deliveryId: string;
  target: string;
  body: Body;
  attempt: number;
  enqueuedAt: number;
  /**
   * Persists a callback's result by key for this message and target, so a
   * retried delivery reuses it. Deleted when the delivery is acked or dead-lettered.
   */
  memoize: DurableMemoize;
  ack(): Promise<void>;
  retry(delayMs?: number): Promise<void>;
  deadLetter(): Promise<void>;
};

export type FanoutTarget<Body> = ExecutionPolicyOptions &
  (
    | {
        deliver(
          messages: DurabilityFanoutMessage<Body>[]
        ): void | Promise<void>;
        /**
         * Acks every message the consumer leaves unsettled when `deliver`
         * returns without throwing, in one transaction instead of one call
         * per message. Explicit `retry()` and `deadLetter()` still apply.
         */
        ackOnReturn?: boolean;
        storage?: never;
      }
    | { storage: MessageWrite<Body>; deliver?: never; ackOnReturn?: never }
  );

export type FanoutEnqueueOptions = {
  /** Omit for all static targets. Redrive specifies only the failed target. */
  targets?: readonly string[];
};

export type DurabilityFanoutConfig<Body> = SchedulerAttachment &
  ExecutionPolicyOptions & {
    /**
     * Stable channel ID. Instances on one scheduler share storage, partitioned
     * by channel; target IDs and deduplication keys are independent in each
     * channel, so a library can attach its own fanout beside the application's.
     * Defaults to `default`.
     */
    channel?: string;
    targets: Record<string, FanoutTarget<Body>>;
    routing?: RoutingLoad;
    /** Receives terminal failures. Without it, terminal deliveries are dropped. */
    dlq?: MessageWrite<Body>;
    maxBatchSize?: number;
    /**
     * Holds first deliveries for up to this many milliseconds so messages
     * arriving together share a batch. Defaults to 0 (deliver immediately).
     */
    batchDelayMs?: number;
    onLifecycleEvent?: LifecycleHook;
  };

/** A lifecycle event for one of this instance's deliveries. */
export type DurabilityFanoutEvent =
  | Extract<DurabilityLifecycleEvent, { entityKind: 'fanout_delivery' }>
  | Extract<DurabilityLifecycleEvent, { type: 'purged' }>;
