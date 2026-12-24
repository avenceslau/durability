import { traceLifecycle } from './dev.ts';
import { reportFailure, type SerializedError } from './errors.ts';

export type OperationLifecycleEntity = {
  entityKind: 'operation';
  operation: string;
  id: string;
  generation: string;
};

export type AlarmLifecycleEntity = {
  entityKind: 'named_alarm';
  alarm: string;
  id: string;
  generation: string;
};

export type FanoutLifecycleEntity = {
  entityKind: 'fanout_delivery';
  id: string;
  target: string;
  generation: string;
};

/** How an outbox channel delivers: the newest value of each key, or every entry in the order it was staged. */
export type OutboxMode = 'replace' | 'queue';

export type OutboxLifecycleEntity = {
  entityKind: 'outbox_entry';
  mode: OutboxMode;
  channel: string;
  /** The staged key. */
  id: string;
  /**
   * What `stage` returned for the entry, as a string: the value's version in
   * replace mode, the entry's position in its channel in queue mode.
   */
  generation: string;
};

export type LifecycleEntity =
  | OperationLifecycleEntity
  | AlarmLifecycleEntity
  | FanoutLifecycleEntity
  | OutboxLifecycleEntity;

type AttemptSettled = {
  type: 'attempt_settled';
  timestamp: number;
  attempt: number;
  durationMs: number;
};

/** Best-effort metrics signal for queue lifecycle changes. */
export type DurabilityLifecycleEvent =
  | ((
      | OperationLifecycleEntity
      | FanoutLifecycleEntity
      | OutboxLifecycleEntity
    ) & {
      type: 'registered';
      timestamp: number;
      attempt: 0;
    })
  | (AlarmLifecycleEntity & {
      type: 'scheduled';
      timestamp: number;
      attempt: 0;
      scheduledTime: number;
    })
  | (LifecycleEntity & {
      type: 'attempt_started';
      timestamp: number;
      attempt: number;
    })
  | (LifecycleEntity &
      AttemptSettled & {
        outcome: 'completed';
        /**
         * The handler's return value. Omitted by default to keep result
         * content out of telemetry; present only when the emitting instance
         * opts in (e.g. Durability's `includeResults`). Always absent for
         * fanout acknowledgements.
         */
        result?: unknown;
      })
  | (LifecycleEntity &
      AttemptSettled & {
        outcome: 'retry_scheduled';
        error: SerializedError;
        nextAttemptAt: number;
      })
  | (LifecycleEntity &
      AttemptSettled & { outcome: 'failed'; error: SerializedError })
  | (LifecycleEntity & {
      type: 'terminal';
      timestamp: number;
      attempt: number;
      reason: 'attempts_exhausted' | 'dead_lettered';
      error: SerializedError;
    })
  | {
      type: 'purged';
      entityKind: LifecycleEntity['entityKind'];
      timestamp: number;
      before: number;
      count: number;
    };

export type LifecycleHook = (
  event: DurabilityLifecycleEvent
) => void | Promise<void>;

export type Emit = (event: DurabilityLifecycleEvent) => void;

export type LifecycleHooks = {
  emit: Emit;
  add: (hook: LifecycleHook) => () => void;
};

/** Fans one helper's lifecycle events out to every attached hook. */
export const createLifecycleHooks = (
  emitter: (hook: LifecycleHook) => Emit,
  initial: LifecycleHook | null
): LifecycleHooks => {
  const emits = new Set<Emit>();

  const add = (hook: LifecycleHook) => {
    const emit = emitter(hook);
    emits.add(emit);

    return () => {
      emits.delete(emit);
    };
  };

  if (initial !== null) {
    add(initial);
  }

  return {
    emit: traceLifecycle((event) => {
      for (const emit of emits) {
        emit(event);
      }
    }),
    add,
  };
};

/**
 * Wraps a consumer hook so it can never affect queue state: synchronous throws
 * and rejections are logged, and promises ride on `waitUntil` when available.
 */
export const createEmitter = <
  Event extends { entityKind: string; type: string; id?: string } =
    DurabilityLifecycleEvent,
>(
  hook: ((event: Event) => void | Promise<void>) | null,
  waitUntil: ((promise: Promise<unknown>) => void) | null
): ((event: Event) => void) => {
  if (hook === null) {
    return () => undefined;
  }

  return (event) => {
    const report = (cause: unknown): void =>
      reportFailure(
        'durability.lifecycle_hook.failed',
        {
          entityKind: event.entityKind,
          lifecycleType: event.type,
          entityId: 'id' in event ? event.id : 'durability',
        },
        cause
      );

    try {
      const result = hook(event);

      if (result === undefined) {
        return;
      }

      const caught = Promise.resolve(result).catch(report);

      if (waitUntil === null) {
        return;
      }

      try {
        waitUntil(caught);
      } catch (error) {
        report(error);
      }
    } catch (error) {
      report(error);
    }
  };
};
