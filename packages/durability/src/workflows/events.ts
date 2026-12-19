const eventTypes = [
  'workflow_queued',
  'workflow_started',
  'workflow_running',
  'workflow_paused',
  'workflow_waiting_for_pause',
  'workflow_waiting',
  'workflow_completed',
  'workflow_errored',
  'workflow_terminated',
  'step_started',
  'step_completed',
  'step_errored',
  'attempt_started',
  'attempt_completed',
  'attempt_errored',
  'sleep_started',
  'sleep_completed',
  'wait_started',
  'wait_completed',
  'wait_timed_out',
  'rollback_started',
  'rollback_step_started',
  'rollback_step_completed',
  'rollback_step_errored',
  'rollback_attempt_started',
  'rollback_attempt_completed',
  'rollback_attempt_errored',
  'rollback_completed',
  'rollback_errored',
] as const;

export type WorkflowEventType = (typeof eventTypes)[number];

export function isEventType(value: unknown): value is WorkflowEventType {
  return eventTypes.some((type) => type === value);
}

export function isEventId(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
