import type { SchedulerAttachment } from '../../scheduler/index.js';
import type { DurabilityRetryOptions } from '../../shared/policy.js';
import type {
  PermitGrant,
  PermitRequest,
  PermitSync,
  PermitSyncResult,
  SemaphoreBlockedReason,
} from '../protocol.js';

export type SemaphoreInput<Body> = {
  /** Stable job ID, unique within this queue even after release. Defaults to random. */
  id?: string;
  /** Semaphore key: the name of the holder Durable Object, e.g. an account ID. */
  key: string;
  /** Optional sub-partition with its own ceiling at the holder. Defaults to ''. */
  group?: string;
  body: Body;
};

export type AdmittedItem<Body> = {
  id: string;
  key: string;
  group: string;
  body: Body;
  enqueuedAt: number;
  admittedAt: number;
  /** `grant`: confirmed by the holder; `lease`: drawn locally from a lease. */
  via: 'grant' | 'lease';
};

export type SemaphoreItemStatus =
  | { state: 'queued'; enqueuedAt: number; blocked?: SemaphoreBlockedReason }
  | { state: 'claiming'; enqueuedAt: number }
  | { state: 'admitted'; enqueuedAt: number; admittedAt: number };

/** What the queue needs from `DurabilitySemaphore.client()`. */
export type SemaphoreHolder = {
  request(key: string, message: PermitRequest): Promise<PermitGrant>;
  sync(key: string, message: PermitSync): Promise<PermitSyncResult>;
};

export type DurabilitySemaphoreQueueConfig<Body> = SchedulerAttachment & {
  /**
   * Stable queue ID. Queues on one object share storage, partitioned by
   * channel, and may reuse item IDs and keys. The holder counts a named
   * queue's permits under `clientId` and this channel, so queues sharing a
   * `clientId` never see each other's grants or leases; a named queue admits
   * nothing through a holder too old to acknowledge its channel. Which holder
   * pool a key reaches is decided by `server`, not by this channel. Defaults
   * to `default`.
   */
  channel?: string;
  /** The holder, from `DurabilitySemaphore.client()`; caller transforms apply. */
  server: SemaphoreHolder;
  /** Stable identity of this client Durable Object, e.g. `ctx.id.toString()`. */
  clientId: string;
  /**
   * Receives items once the holder has confirmed their permits, after the
   * admission commits. Retried until it returns; must be idempotent on item ID.
   */
  admit(items: AdmittedItem<Body>[]): void | Promise<void>;
  /**
   * Returns which of these admitted items are done. The queue asks on its own
   * alarm and releases them, so a permit whose `release()` was lost (a
   * best-effort lifecycle hook, a crash) still comes back. Without it,
   * `release()` is the only way a permit returns.
   */
  finished?(ids: string[]): string[] | Promise<string[]>;
  /** How long an admitted item runs before `finished` is asked, and between asks. Defaults to 60 seconds. */
  finishedCheckMs?: number;
  /** Items per `admit()` and `finished()` call. Defaults to 100. */
  maxAdmitBatch?: number;
  /** Maximum duration of one `admit()` call. Defaults to 60 seconds. */
  attemptTimeoutMs?: number;
  /** Backoff for failed `admit()` calls and holder requests. */
  retries?: Pick<DurabilityRetryOptions, 'delay'>;
  onLifecycleEvent?: (
    event: DurabilitySemaphoreQueueEvent
  ) => void | Promise<void>;
};

export type DurabilitySemaphoreQueueEvent =
  | {
      entityKind: 'semaphore_item';
      type: 'queued' | 'released' | 'cancelled';
      timestamp: number;
      id: string;
      key: string;
      group: string;
    }
  | {
      entityKind: 'semaphore_item';
      type: 'admitted';
      timestamp: number;
      id: string;
      key: string;
      group: string;
      waitMs: number;
    }
  | {
      entityKind: 'semaphore_item';
      type: 'blocked';
      timestamp: number;
      key: string;
      group: string;
      reason: SemaphoreBlockedReason;
      count: number;
    };
