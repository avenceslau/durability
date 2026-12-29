import type {
  DurabilityLifecycleEvent,
  LifecycleHook,
} from '../shared/lifecycle.ts';
import type {
  DurabilityAlarmMethodOptions,
  ExecutionPolicyOptions,
} from '../shared/policy.ts';
import type { RecurringAlarm } from './every.ts';
import type { SchedulerAttachment } from '../scheduler/index.ts';
import type { DurableMemoize } from '../memoize/index.ts';

export type DurableAlarmInfo = {
  name: string;
  scheduledTime: number;
  /**
   * One-based attempt ordinal for this scheduled occurrence, durably recorded
   * before the handler runs. It is retry and logging context, not a record of
   * what the handler did: never gate once-only work on it (such as
   * `attempt === 1`). Key such work on durable state keyed by `idempotencyKey`
   * instead. See the README identity glossary.
   */
  attempt: number;
  isRetry: boolean;
  retryCount: number;
  /**
   * Stable key shared by every attempt of this scheduled occurrence. This is
   * the occurrence's logical identity: pass it to downstream services for
   * deduplication rather than relying on `attempt`.
   */
  idempotencyKey: string;
  /** Aborts when the attempt exceeds its configured timeout. */
  signal: AbortSignal;
  /** Persists a callback's result by key so a retry of this occurrence reuses it. */
  memoize: DurableMemoize;
  /** Invocation information for the shared physical Durable Object alarm. */
  platform: AlarmInvocationInfo | undefined;
};

export type DurableAlarmHandler = (
  info: DurableAlarmInfo
) => void | Promise<void>;

export type DurabilityAlarmsOptions<Names extends string = string> =
  ExecutionPolicyOptions & {
    methods?: Partial<Record<NoInfer<Names>, DurabilityAlarmMethodOptions>>;
    /** Receives best-effort, non-durable lifecycle metrics events. */
    onLifecycleEvent?: LifecycleHook;
  };

export type DurabilityAlarmsConfig<
  Names extends string = string,
  Level extends string = never,
> = DurabilityAlarmsOptions<Names> &
  SchedulerAttachment & {
    /**
     * Alarm handlers keyed by the scheduling method names they become. A
     * handler built by {@link every} recurs at the period of the current
     * activity level.
     */
    handlers: Record<
      Names,
      DurableAlarmHandler | RecurringAlarm<NoInfer<Level> | '*'>
    >;
    /**
     * Returns the object's current activity level. Recurring alarms read it
     * when an attempt starts, to skip a level they list no period for, and
     * when it settles, to schedule the next occurrence. It must be
     * synchronous and must not throw.
     */
    activity?: () => Level;
    /**
     * Stable channel ID. Instances on one scheduler share storage,
     * partitioned by channel; alarm names are unique within a channel, and
     * each instance runs, lists and purges only its own. A library should
     * use its own channel so its alarms never meet the application's.
     * Defaults to `default`.
     */
    channel?: string;
  };

export type DurabilityAlarmEvent =
  | Extract<DurabilityLifecycleEvent, { entityKind: 'named_alarm' }>
  | Extract<DurabilityLifecycleEvent, { type: 'purged' }>;

/** Schedules (or replaces) the named alarm's pending occurrence. */
export type DurableNamedAlarm = ((scheduledTime: number) => Promise<void>) & {
  /**
   * Experimental. Deletes the alarm's pending occurrence and reconciles the
   * physical alarm, then aborts only that occurrence’s attempt. It can no
   * longer retry when it settles, but calling the scheduling method again,
   * including from that handler, schedules a new occurrence. Resolves whether
   * a pending occurrence was deleted.
   */
  cancel: () => Promise<boolean>;
  /** Reads the current occurrence in this channel, or null if none is stored. */
  inspect: () => DurableAlarmSnapshot | null;
};

/** Read-only view of a named alarm. Times are Unix milliseconds. */
export type DurableAlarmSnapshot = {
  /** Time the occurrence was registered. */
  createdAt: number;
  /** Scheduled time passed to the handler, unchanged by retries. */
  scheduledTime: number;
  /** Number of attempts claimed, including any in progress. */
  attempt: number;
  /** The most recent error's name, without its message or stack. */
  lastErrorName: string | null;
} & (
  | { status: 'pending'; nextAttemptAt: number }
  | { status: 'failed'; nextAttemptAt: null }
);
