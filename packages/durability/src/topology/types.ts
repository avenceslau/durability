import type { DurabilityOutboxEvent } from '../outbox/index.ts';
import type { SchedulerAttachment } from '../scheduler/index.ts';
import type {
  TopologyMember,
  TopologyMemberInput,
  TopologySnapshot,
} from './snapshot.ts';

/** `write` channels reach active members; `read` channels reach draining members too. */
export type TopologyRole = 'write' | 'read';

/** Publication and sync never give up: a stale topology must still converge. */
export type TopologyRetryOptions = {
  /** Maximum duration of one write or delivery. Defaults to 30 seconds. */
  attemptTimeoutMs?: number;
  retries?: {
    /** Delay in milliseconds after a failed attempt. Defaults to jittered exponential backoff capped at 5 minutes. */
    delay?: (attempt: number) => number;
  };
};

export type TopologyStateUpdate<Value> = {
  group: string;
  channel: string;
  /** Increases on every update sent to this member. Apply only versions newer than the last one applied. */
  version: number;
  topologyVersion: number;
  value: Value;
};

export type TopologyPublisher<Meta> = TopologyRetryOptions & {
  /** Must be idempotent. Store `encoded` as is: it is what the client reads. */
  write(snapshot: TopologySnapshot<Meta>, encoded: string): Promise<void>;
  delete(group: string, version: number): Promise<void>;
};

export type TopologyChannel<Value, Meta> = TopologyRetryOptions & {
  /** Defaults to `write`. */
  members?: TopologyRole;
  deliver(
    member: TopologyMember<Meta>,
    update: TopologyStateUpdate<Value>
  ): void | Promise<void>;
};

/**
 * Publication and sync run on outbox channels keyed by group and by
 * `[group, member]`. On the default instance channel these are
 * `durability.topology` and `durability.topology.<state>`; on another instance
 * channel they are JSON arrays: `["durability.topology", <channel>,
 * "publication"]` and `["durability.topology", <channel>, "state", <state>]`.
 */
export type DurabilityTopologyEvent = DurabilityOutboxEvent;

export type DurabilityTopologyConfig<
  Meta,
  States extends Record<string, unknown>,
> = SchedulerAttachment &
  TopologyRetryOptions & {
    /**
     * Stable instance ID. Topologies on one scheduler share storage,
     * partitioned by channel; each owns its groups, states, publisher, and
     * deliveries, so the same group name in two channels is two groups.
     * Defaults to `default`.
     */
    channel?: string;
    /** Without a publisher, membership is only visible inside this object. */
    publish?: TopologyPublisher<Meta>;
    states?: { [Name in keyof States]: TopologyChannel<States[Name], Meta> };
    onLifecycleEvent?: (event: DurabilityTopologyEvent) => void | Promise<void>;
  };

export type TopologyCurrent<Meta, States> = {
  members: readonly TopologyMember<Meta>[];
  states: Partial<States>;
};

export type TopologyDraft<Meta, States> = {
  /** Omit to keep the current members. */
  members?: readonly TopologyMemberInput<Meta>[];
  /** Only the channels being set. */
  states?: Partial<States>;
};
