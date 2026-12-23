type Failure = { error: { name: string; message: string } };

type Step = { stepName: string };

type Attempt = Step & { attempt: number };

export type NativeEvent = {
  instanceId: string;
  eventId: number;
  timestamp: number;
} & (
  | {
      type:
        | 'workflow_queued'
        | 'workflow_running'
        | 'workflow_paused'
        | 'workflow_waiting_for_pause'
        | 'workflow_waiting'
        | 'workflow_terminated';
    }
  | { type: 'workflow_started'; params?: unknown }
  | { type: 'workflow_completed'; output?: unknown }
  | ({ type: 'workflow_errored' } & Failure)
  | ({
      type: 'step_started' | 'rollback_step_started';
      config?: unknown;
    } & Step)
  | ({ type: 'step_completed'; output?: unknown } & Step)
  | ({
      type:
        | 'step_errored'
        | 'rollback_step_completed'
        | 'sleep_completed'
        | 'wait_completed'
        | 'wait_timed_out';
    } & Step)
  | ({
      type:
        | 'attempt_started'
        | 'attempt_completed'
        | 'rollback_attempt_started'
        | 'rollback_attempt_completed';
    } & Attempt)
  | ({
      type: 'attempt_errored' | 'rollback_attempt_errored';
      retryDelayMs?: number;
    } & Attempt &
      Failure)
  | ({ type: 'sleep_started'; durationMs: number } & Step)
  | ({ type: 'wait_started'; eventType: string } & Step)
  | { type: 'rollback_started' | 'rollback_completed' | 'rollback_errored' }
  | ({ type: 'rollback_step_errored' } & Step & Failure)
);

export function isEventId(eventId: number): boolean {
  return Number.isSafeInteger(eventId) && eventId >= 0;
}

export function parseEventId(text: string): number | null {
  const eventId = Number(text);

  return /^(0|[1-9]\d*)$/.test(text) && isEventId(eventId) ? eventId : null;
}
