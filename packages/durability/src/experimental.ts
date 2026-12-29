/**
 * APIs that may change or be removed in a minor release. Pin an exact
 * version of `durability` when depending on them.
 *
 * @packageDocumentation
 */
export {
  DurabilityKeyedAlarms,
  type DurabilityKeyedAlarmsConfig,
  type DurableKeyedAlarmInfo,
} from './alarms/index.ts';

export {
  DurabilityTracker,
  type DurabilityTrackerConfig,
  type TrackedHandle,
  type TrackedItem,
  type TrackedResult,
  type TrackedWaitOptions,
  type TrackerHandle,
  type TrackerPage,
  type TrackerQuery,
  type TrackerRecord,
  type TrackerRecordPage,
} from './tracker/index.ts';

export type {
  TrackedEntry,
  TrackedPage,
  TrackedQuery,
  TrackedRecord,
  TrackedResults,
  TrackedSource,
  TrackedState,
  TrackedStatus,
} from './tracker/source.ts';

export {
  DurabilityOutbox,
  type DurabilityOutboxConfig,
  type DurabilityOutboxEvent,
  type OutboxEntry,
  type QueuedOutboxEntry,
} from './outbox/index.ts';

export { OutboxTimeoutError } from './outbox/errors.ts';

export { durabilityOutboxMigrations } from './outbox/migrations.ts';

export {
  DurabilityTopology,
  type DurabilityTopologyConfig,
  type DurabilityTopologyEvent,
  type TopologyChannel,
  type TopologyCurrent,
  type TopologyDraft,
  type TopologyPublisher,
  type TopologyRetryOptions,
  type TopologyRole,
  type TopologyStateUpdate,
} from './topology/index.ts';

export type {
  TopologyClient,
  TopologyClientConfig,
  TopologySource,
  TopologyView,
} from './topology/client.ts';

export type {
  TopologyMember,
  TopologyMemberInput,
  TopologyMemberState,
  TopologySnapshot,
} from './topology/snapshot.ts';

export {
  TopologyError,
  TopologyUnavailableError,
  type TopologyFallbackReason,
} from './topology/errors.ts';

export { durabilityTopologyMigrations } from './topology/migrations.ts';

export {
  DurabilitySchedule,
  type DurabilityScheduleConfig,
  type DurabilityScheduleEvent,
  type ScheduleDefinition,
  type ScheduledOutcomeDelivery,
  type ScheduledRun,
  type ScheduledRunContext,
  type ScheduledRunOutcome,
  type ScheduleState,
} from './schedule/index.ts';

export {
  ScheduledOutcomeTimeoutError,
  ScheduledRunInterruptedError,
  ScheduledRunTimeoutError,
} from './schedule/errors.ts';

export { durabilityScheduleMigrations } from './schedule/migrations.ts';
