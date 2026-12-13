import {
  DurabilityTopology,
  type DurabilityTopologyConfig,
  type DurabilityTopologyEvent,
  type TopologyChannel,
  type TopologyClient,
  type TopologyClientConfig,
  type TopologyCurrent,
  type TopologyDraft,
  type TopologyFallbackReason,
  type TopologyMember,
  type TopologyMemberInput,
  type TopologyMemberState,
  type TopologyPublisher,
  type TopologyRetryOptions,
  type TopologyRole,
  type TopologySnapshot,
  type TopologySource,
  type TopologyStateUpdate,
  type TopologyView,
  TopologyError,
  TopologyUnavailableError,
} from 'durability/experimental';
import { Effect, Option } from 'effect';
import type { Context, Scope, Tracer } from 'effect';
import { AttemptRunner, type AttemptRunnerService } from './AttemptRunner.js';
import {
  TopologyInvalidReason,
  TopologyUnavailableReason,
  type DurabilityError,
  type DurabilityErrorClassifier,
} from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  executeBoundedAttempt,
  registerRawHandle,
  stripTransientContext,
  tryDurabilityPromise,
  tryDurabilitySync,
  type AttemptServices,
} from './internal/bridge.js';

export type {
  DurabilityTopologyEvent,
  TopologyClient,
  TopologyCurrent,
  TopologyDraft,
  TopologyFallbackReason,
  TopologyMember,
  TopologyMemberInput,
  TopologyMemberState,
  TopologyRetryOptions,
  TopologyRole,
  TopologySnapshot,
  TopologySource,
  TopologyStateUpdate,
  TopologyView,
};

/** Phantom type marker allowing `Topology.make` / `Topology.client` to fix `Meta` while inferring services. */
export interface TopologyMeta<Meta> {
  readonly _meta?: Meta;
}

/** Declares the member metadata type for `Topology.make` or `Topology.client`. */
export const meta = <Meta>(): TopologyMeta<Meta> => ({});

/** Effectful publisher for `Topology.make`. */
export type EffectTopologyPublisher<
  Meta,
  WE = never,
  WR = never,
  DE = never,
  DR = never,
> = TopologyRetryOptions & {
  /** Must be idempotent. Store `encoded` as is: it is what the client reads. */
  readonly write: (
    snapshot: TopologySnapshot<Meta>,
    encoded: string
  ) => Effect.Effect<void, WE, WR>;
  readonly delete: (
    group: string,
    version: number
  ) => Effect.Effect<void, DE, DR>;
};

/** Effectful state delivery channel for `Topology.make`. */
export type EffectTopologyChannel<
  Value,
  Meta,
  E = never,
  R = never,
> = TopologyRetryOptions & {
  readonly members?: TopologyRole | undefined;
  readonly deliver: (
    member: TopologyMember<Meta>,
    update: TopologyStateUpdate<Value>
  ) => Effect.Effect<void, E, R>;
};

/** Map of Effect state delivery channels for `Topology.make`. */
export type EffectTopologyChannels<Meta> = Record<
  string,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  EffectTopologyChannel<any, Meta, any, any>
>;

type ChannelValue<Channel> = Channel extends {
  readonly deliver: (
    member: never,
    update: TopologyStateUpdate<infer Value>
  ) => Effect.Effect<void, infer _E, infer _R>;
}
  ? Value
  : never;

type ChannelServices<Channel> = Channel extends {
  readonly deliver: (
    member: never,
    update: never
  ) => Effect.Effect<void, infer _E, infer R>;
}
  ? R
  : never;

/** State value map extracted from an `EffectTopologyChannels` definition. */
export type TopologyStatesOf<Channels extends Record<string, unknown>> = {
  [Name in Exclude<keyof Channels, symbol> as `${Name}`]: ChannelValue<
    Channels[Name]
  >;
};

/** Union of Effect services required by every state channel in a map. */
export type EffectTopologyChannelServices<
  Channels extends Record<string, unknown>,
> = {
  [Name in Exclude<keyof Channels, symbol>]: ChannelServices<Channels[Name]>;
}[Exclude<keyof Channels, symbol>];

/** Configuration for `Topology.make`. */
export type TopologyConfig<
  Meta,
  Channels extends EffectTopologyChannels<Meta>,
  WE = never,
  WR = never,
  DE = never,
  DR = never,
  LE = never,
  LR = never,
> = TopologyRetryOptions & {
  /** Optional phantom metadata marker created with `Topology.meta<MyMeta>()`. */
  readonly meta?: TopologyMeta<Meta> | undefined;
  readonly channel?: string | undefined;
  readonly publish?: EffectTopologyPublisher<Meta, WE, WR, DE, DR> | undefined;
  readonly states?:
    | (Channels & EffectTopologyChannels<NoInfer<Meta>>)
    | undefined;
  readonly onLifecycleEvent?:
    | ((event: DurabilityTopologyEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect facade over `DurabilityTopology`. */
export interface EffectTopology<Meta, States extends Record<string, unknown>> {
  /** Underlying `DurabilityTopology` instance for migrations or interop. */
  readonly raw: DurabilityTopology<Meta, States>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /**
   * Applies one topology change atomically. `next` must stay synchronous
   * because upstream runs it inside a SQLite transaction.
   */
  readonly update: (
    group: string,
    next: (
      current: TopologyCurrent<Meta, States>
    ) => TopologyDraft<Meta, States>
  ) => Effect.Effect<
    { readonly snapshot: TopologySnapshot<Meta>; readonly published: boolean },
    DurabilityError
  >;
  /** Marks `group` deleted and attempts one publication of the deletion. */
  readonly delete: (
    group: string
  ) => Effect.Effect<{ readonly published: boolean }, DurabilityError>;
  /** Reads the latest committed snapshot for `group`. */
  readonly snapshot: (
    group: string
  ) => Effect.Effect<Option.Option<TopologySnapshot<Meta>>, DurabilityError>;
}

interface BoundChannel<Meta, R> extends TopologyRetryOptions {
  readonly members?: TopologyRole | undefined;
  readonly deliver: (
    member: TopologyMember<Meta>,
    update: TopologyStateUpdate<unknown>
  ) => Effect.Effect<void, never, R | Scope.Scope | Tracer.ParentSpan>;
}

const defaultTopologyTimeoutMs = 30_000;

const classifyTopologyCause: DurabilityErrorClassifier = (cause) => {
  if (cause instanceof TopologyUnavailableError) {
    return new TopologyUnavailableReason({
      group: cause.group,
      fallbackReason: cause.reason,
      detail: cause.message,
    });
  }

  if (cause instanceof TopologyError) {
    return new TopologyInvalidReason({ detail: cause.message });
  }

  return undefined;
};

const wrapStateChannel = <Meta, R>(
  name: string,
  channel: BoundChannel<Meta, R>,
  defaultTimeoutMs: number,
  runner: AttemptRunnerService,
  captured: Context.Context<R>
): TopologyChannel<unknown, Meta> => {
  const { deliver, members, ...retry } = channel;
  const timeoutMs = retry.attemptTimeoutMs ?? defaultTimeoutMs;

  const rawChannel: TopologyChannel<unknown, Meta> = {
    ...retry,
    deliver: (member, update) =>
      executeBoundedAttempt(
        runner,
        captured,
        { kind: 'topology_deliver', name, id: `${update.group}:${member.id}` },
        {
          'durability.entity': 'topology_deliver',
          'durability.name': name,
          'durability.id': `${update.group}:${member.id}`,
        },
        Effect.suspend(() => deliver(member, update)),
        timeoutMs
      ),
  };

  if (members !== undefined) {
    rawChannel.members = members;
  }

  return rawChannel;
};

/**
 * Creates an Effect-wrapped `DurabilityTopology` attached to the `Scheduler`
 * service in context.
 */
export const make = <
  Meta = undefined,
  const Channels extends EffectTopologyChannels<NoInfer<Meta>> = Record<
    never,
    never
  >,
  WE = never,
  WR = never,
  DE = never,
  DR = never,
  LE = never,
  LR = never,
>(
  config: TopologyConfig<Meta, Channels, WE, WR, DE, DR, LE, LR> = {}
): Effect.Effect<
  EffectTopology<Meta, TopologyStatesOf<Channels>>,
  never,
  | Scheduler
  | AttemptServices<WR | DR | EffectTopologyChannelServices<Channels> | LR>
> =>
  Effect.gen(function* () {
    type States = TopologyStatesOf<Channels>;

    type CapturedServices = AttemptServices<
      WR | DR | EffectTopologyChannelServices<Channels> | LR
    >;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const {
      meta: _meta,
      channel,
      publish,
      states,
      onLifecycleEvent,
      attemptTimeoutMs,
      retries,
    } = config;

    const topologyConfig: DurabilityTopologyConfig<Meta, States> = {
      scheduler: scheduler.raw,
    };

    if (channel !== undefined) {
      topologyConfig.channel = channel;
    }

    if (attemptTimeoutMs !== undefined) {
      topologyConfig.attemptTimeoutMs = attemptTimeoutMs;
    }

    if (retries !== undefined) {
      topologyConfig.retries = retries;
    }

    const defaultTimeoutMs = attemptTimeoutMs ?? defaultTopologyTimeoutMs;

    if (publish !== undefined) {
      const { write, delete: del, ...publishRetry } = publish;

      const rawPublish: TopologyPublisher<Meta> = {
        ...publishRetry,
        write: (snapshot, encoded) =>
          executeAttempt(
            runner,
            captured,
            { kind: 'topology_publish', name: 'write', id: snapshot.group },
            {
              'durability.entity': 'topology_publish',
              'durability.name': 'write',
              'durability.id': snapshot.group,
            },
            Effect.suspend(() => write(snapshot, encoded))
          ),
        delete: (group, version) =>
          executeAttempt(
            runner,
            captured,
            { kind: 'topology_publish', name: 'delete', id: group },
            {
              'durability.entity': 'topology_publish',
              'durability.name': 'delete',
              'durability.id': group,
            },
            Effect.suspend(() => del(group, version))
          ),
      };

      topologyConfig.publish = rawPublish;
    }

    if (states !== undefined) {
      // SAFETY: null-prototype map avoids prototype collisions for state names
      // and is populated below for every non-symbol key of `states`.
      const rawStates = Object.create(null) as NonNullable<
        DurabilityTopologyConfig<Meta, States>['states']
      >;

      for (const name of Object.keys(states)) {
        const entry = states[name];

        if (entry === undefined) {
          continue;
        }

        // SAFETY: `entry` is a state channel whose Effect services are included
        // in `CapturedServices` (aside from per-attempt `Scope` and `ParentSpan`).
        const bound = entry as BoundChannel<Meta, CapturedServices>;

        Object.defineProperty(rawStates, name, {
          value: wrapStateChannel(
            name,
            bound,
            defaultTimeoutMs,
            runner,
            captured
          ),
          enumerable: true,
        });
      }

      topologyConfig.states = rawStates;
    }

    if (onLifecycleEvent !== undefined) {
      topologyConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'topology' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() => onLifecycleEvent(event))
        );
    }

    const raw = new DurabilityTopology<Meta, States>(topologyConfig);

    const handle: EffectTopology<Meta, States> = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise(
          'topology.alarm',
          () => raw.alarm(info),
          classifyTopologyCause
        ),
      update: (group, next) =>
        tryDurabilityPromise(
          'topology.update',
          () => raw.update(group, next),
          classifyTopologyCause
        ),
      delete: (group) =>
        tryDurabilityPromise(
          'topology.delete',
          () => raw.delete(group),
          classifyTopologyCause
        ),
      snapshot: (group) =>
        tryDurabilitySync(
          'topology.snapshot',
          () => raw.snapshot(group),
          classifyTopologyCause
        ).pipe(Effect.map(Option.fromUndefinedOr)),
    };

    registerRawHandle(handle, raw);

    return handle;
  });

/** Configuration for `Topology.client`. */
export type EffectTopologyClientConfig<
  Meta = undefined,
  RE = never,
  RR = never,
  FE = never,
  FR = never,
> = Omit<TopologyClientConfig<Meta>, 'read' | 'fallback'> & {
  /** Optional phantom metadata marker created with `Topology.meta<MyMeta>()`. */
  readonly meta?: TopologyMeta<Meta> | undefined;
  readonly read: (
    group: string
  ) => Effect.Effect<string | null | undefined, RE, RR>;
  readonly fallback?:
    | ((
        group: string,
        reason: TopologyFallbackReason
      ) => Effect.Effect<TopologySnapshot<Meta> | undefined, FE, FR>)
    | undefined;
};

/** Effect facade over `TopologyClient`. */
export interface EffectTopologyClient<Meta = undefined> {
  /** Underlying `TopologyClient` instance. */
  readonly raw: TopologyClient<Meta>;
  /** Returns the group's topology view from cache, store, or configured fallback. */
  readonly get: (
    group: string
  ) => Effect.Effect<TopologyView<Meta>, DurabilityError>;
}

/**
 * Creates a read-only Effect `TopologyClient` whose `read` and `fallback`
 * Effects capture their services once at construction time.
 */
export const client = <
  Meta = undefined,
  RE = never,
  RR = never,
  FE = never,
  FR = never,
>(
  config: EffectTopologyClientConfig<Meta, RE, RR, FE, FR>
): Effect.Effect<EffectTopologyClient<Meta>, never, AttemptServices<RR | FR>> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<RR | FR>;

    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { meta: _meta, read, fallback, ...rest } = config;
    const readTimeoutMs = rest.readTimeoutMs ?? 1_000;

    if (readTimeoutMs > 2 ** 31 - 1) {
      throw new RangeError('readTimeoutMs must be at most 2147483647');
    }

    const clientConfig: TopologyClientConfig<Meta> = {
      ...rest,
      read: (group) =>
        executeBoundedAttempt(
          runner,
          captured,
          { kind: 'topology_client', name: 'read', id: group },
          {
            'durability.entity': 'topology_client',
            'durability.name': 'read',
            'durability.id': group,
          },
          Effect.suspend(() => read(group)),
          readTimeoutMs
        ),
    };

    if (fallback !== undefined) {
      clientConfig.fallback = (group, reason) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'topology_client', name: 'fallback', id: group },
          {
            'durability.entity': 'topology_client',
            'durability.name': 'fallback',
            'durability.id': group,
          },
          Effect.suspend(() => fallback(group, reason))
        );
    }

    const raw = DurabilityTopology.client<Meta>(clientConfig);

    const handle: EffectTopologyClient<Meta> = {
      raw,
      get: (group) =>
        tryDurabilityPromise(
          'topology.client.get',
          () => raw.get(group),
          classifyTopologyCause
        ),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
