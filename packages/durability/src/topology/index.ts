import { TopologyError } from './errors.js';
import type { LifecycleHook } from '../shared/lifecycle.js';
import { durabilityTopologyMigrations } from './migrations.js';
import { migrateCapability } from '../shared/migrations.js';
import {
  DurabilityOutbox,
  discardWithin,
  publishNow,
  stageWithin,
} from '../outbox/index.js';
import { isFunction } from '../shared/predicates.js';
import {
  assertChannel,
  defaultChannel,
  DurabilityScheduler,
  engineFor,
  type Engine,
} from '../scheduler/index.js';
import { canonical, deserialize } from '../shared/serialization.js';
import { TopologyClient, type TopologyClientConfig } from './client.js';
import type { TopologyMember, TopologySnapshot } from './snapshot.js';
import type {
  TopologyRole,
  TopologyChannel,
  DurabilityTopologyConfig,
  TopologyCurrent,
  TopologyDraft,
} from './types.js';
import {
  readGroup,
  assertGroup,
  readStates,
  parseMembers,
  parseDraft,
  normalizeMembers,
  writeStates,
} from './groups.js';
import {
  type Publication,
  type Delivery,
  publicationChannelFor,
  stateChannelFor,
  timeoutOf,
  outboxOptions,
  TopologyPublication,
} from './publication.js';

type Channel<Meta> = {
  outbox: DurabilityOutbox<Delivery<Meta>>;
  role: TopologyRole;
};

const deliveryKey = (group: string, member: string): string =>
  JSON.stringify([group, member]);

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  typeof value === 'object' &&
  'then' in value &&
  typeof value.then === 'function';

const inRole = (member: TopologyMember<unknown>, role: TopologyRole): boolean =>
  role === 'read' || member.state === 'active';

/**
 * Experimental. Holds the membership of shard groups inside one coordinator
 * Durable Object, publishes each group's snapshot to a read store, and drives
 * every member to the latest value of each state channel. Only this instance
 * can change or publish its groups; readers use {@link DurabilityTopology.client}.
 */
export class DurabilityTopology<
  Meta = undefined,
  States extends Record<string, unknown> = Record<string, never>,
> {
  readonly #engine: Engine;
  readonly #ownerChannel: string;
  readonly #coordinator: string;
  readonly #publication: DurabilityOutbox<Publication<Meta>> | null;
  readonly #channels = new Map<string, Channel<Meta>>();

  constructor(config: DurabilityTopologyConfig<Meta, States>) {
    const ownerChannel = assertChannel(
      'DurabilityTopology',
      config.channel ?? defaultChannel
    );

    // The outboxes must share this helper's engine, so a private scheduler is
    // created explicitly instead of letting each attach its own.
    const scheduler = config.scheduler ?? new DurabilityScheduler(config);
    this.#engine = engineFor({ scheduler });
    const coordinator = this.#engine.objectId();

    if (coordinator === undefined) {
      throw new TopologyError(
        'DurabilityTopology needs the Durable Object context, which carries its ID'
      );
    }

    this.#ownerChannel = ownerChannel;
    this.#coordinator = coordinator;
    this.#engine.migrateSchema('topology', durabilityTopologyMigrations);

    const publisher = config.publish;

    if (
      publisher !== undefined &&
      (!isFunction(publisher.write) || !isFunction(publisher.delete))
    ) {
      throw new TopologyError('publish needs write and delete functions');
    }

    const publication =
      publisher === undefined
        ? null
        : { publisher, timeoutMs: timeoutOf(publisher, config) };

    const states: Record<
      string,
      TopologyChannel<unknown, Meta>
    > = config.states ?? {};

    const channels = Object.entries(states).map(([name, channel]) => {
      if (!name || !isFunction(channel.deliver)) {
        throw new TopologyError(`Invalid topology channel "${name}"`);
      }

      return {
        name,
        channel,
        timeoutMs: timeoutOf(channel, config),
      };
    });

    // Validate before claiming so config validation failures leave the channel
    // free. Even without outboxes, an instance still owns its channel's groups.
    this.#engine.claimChannel(
      'durability_topology_groups',
      ownerChannel,
      'DurabilityTopology'
    );

    // SAFETY: the outbox only emits outbox events, which is all this hook
    // accepts.
    const onLifecycleEvent = config.onLifecycleEvent as
      | LifecycleHook
      | undefined;

    const lifecycle =
      onLifecycleEvent === undefined ? {} : { onLifecycleEvent };

    const delivery = new TopologyPublication<Meta>(
      this.#engine,
      ownerChannel,
      (sql, group) => this.#stageLatest(sql, group)
    );

    this.#publication =
      publication === null
        ? null
        : new DurabilityOutbox<Publication<Meta>>({
            scheduler,
            channel: publicationChannelFor(ownerChannel),
            ...outboxOptions(
              publication.timeoutMs,
              publication.publisher,
              config
            ),
            ...lifecycle,
            publish: (entries) =>
              delivery.publishSnapshots(
                publication.publisher,
                entries,
                publication.timeoutMs
              ),
          });

    for (const { name, channel, timeoutMs } of channels) {
      this.#channels.set(name, {
        role: channel.members ?? 'write',
        outbox: new DurabilityOutbox<Delivery<Meta>>({
          scheduler,
          channel: stateChannelFor(ownerChannel, name),
          ...outboxOptions(timeoutMs, channel, config),
          ...lifecycle,
          publish: (entries) =>
            delivery.deliver(name, channel, entries, timeoutMs),
        }),
      });
    }
  }

  /** A read-only client for stateless Workers. It never contacts the coordinator. */
  static client<Meta = undefined>(
    config: TopologyClientConfig<Meta>
  ): TopologyClient<Meta> {
    return new TopologyClient(config);
  }

  /** Reverts only the topology tables; outbox channels migrateCapability with `DurabilityOutbox.migrate`. */
  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ) {
    return migrateCapability(
      context.storage,
      'topology',
      durabilityTopologyMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Applies one change in a single transaction. `next` runs inside it and must
   * return synchronously, so nothing can interleave between reading `current`
   * and writing the draft. After the commit, one publish is attempted:
   * `published: false` means the snapshot is not yet final in the store:
   * the write failed, or an older write may still land over it. The outbox
   * keeps going until it is.
   */
  async update(
    group: string,
    next: (
      current: TopologyCurrent<Meta, States>
    ) => TopologyDraft<Meta, States>
  ): Promise<{ snapshot: TopologySnapshot<Meta>; published: boolean }> {
    assertGroup(group);

    const snapshot = await this.#engine.transaction((sql) => {
      const row = readGroup(sql, this.#ownerChannel, group);
      const live = row?.deleted === 0 ? row : undefined;
      const before = live ? parseMembers<Meta>(live) : [];
      const stateRows = readStates(sql, this.#ownerChannel, group);

      // SAFETY: writeStates is the only writer of state rows, storing each
      // channel's value from a Partial<States>.
      const states = Object.fromEntries(
        stateRows.map((state) => [state.channel, deserialize(state.value)])
      ) as Partial<States>;

      // A copy, so an updater that mutates `current` cannot make a change look like a no-op.
      const draft = next({ members: structuredClone(before), states });

      if (isThenable(draft)) {
        throw new TopologyError('update must return its draft synchronously');
      }

      const { members, states: changes } = parseDraft(draft);

      if (!live && members === undefined) {
        throw new TopologyError(
          `Group "${group}" does not exist; set members to create it`
        );
      }

      const now = Date.now();

      const after =
        members === undefined ? before : normalizeMembers(members, before, now);

      const changed =
        !live ||
        canonical(JSON.stringify(after)) !== canonical(JSON.stringify(before));

      const version = changed ? (row?.version ?? 0) + 1 : live.version;

      const current: TopologySnapshot<Meta> = {
        group,
        version,
        coordinator: this.#coordinator,
        members: after,
      };

      if (changed) {
        sql.exec(
          `INSERT INTO durability_topology_groups
             (owner_channel, group_id, version, members, deleted, updated_at)
           VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT(owner_channel, group_id) DO UPDATE SET
             version = excluded.version,
             members = excluded.members,
             deleted = 0,
             updated_at = excluded.updated_at`,
          this.#ownerChannel,
          group,
          version,
          JSON.stringify(after),
          now
        );
        this.#stagePublication(sql, group, { snapshot: current });
      }

      const changedChannels = writeStates(
        this.#ownerChannel,
        this.#channels,
        sql,
        group,
        changes,
        stateRows
      );

      this.#stageDeliveries(
        sql,
        group,
        version,
        before,
        after,
        changedChannels
      );

      return current;
    });

    return { snapshot, published: await this.#publishNow(group) };
  }

  /**
   * Deletes the group in one transaction: members and state values are dropped
   * and pending deliveries discarded. Versions keep counting, so a recreated
   * group is newer than anything readers cached. One publisher delete is
   * attempted after the commit.
   */
  async delete(group: string): Promise<{ published: boolean }> {
    assertGroup(group);
    await this.#engine.transaction((sql) => {
      const row = readGroup(sql, this.#ownerChannel, group);

      if (row?.deleted !== 0) {
        return;
      }

      const version = row.version + 1;
      sql.exec(
        `UPDATE durability_topology_groups
         SET version = ?, members = '[]', deleted = 1, updated_at = ?
         WHERE owner_channel = ? AND group_id = ?`,
        version,
        Date.now(),
        this.#ownerChannel,
        group
      );
      sql.exec(
        `DELETE FROM durability_topology_states
         WHERE owner_channel = ? AND group_id = ?`,
        this.#ownerChannel,
        group
      );

      for (const member of parseMembers<Meta>(row)) {
        for (const channel of this.#channels.values()) {
          discardWithin(channel.outbox, sql, deliveryKey(group, member.id));
        }
      }

      this.#stagePublication(sql, group, { deleted: { group, version } });
    });

    return { published: await this.#publishNow(group) };
  }

  /** Coordinator-local read. Readers elsewhere use the published copy. */
  snapshot(group: string): TopologySnapshot<Meta> | undefined {
    assertGroup(group);
    const row = readGroup(this.#engine.sql, this.#ownerChannel, group);

    if (row?.deleted !== 0) {
      return undefined;
    }

    return {
      group,
      version: row.version,
      coordinator: this.#coordinator,
      members: parseMembers<Meta>(row),
    };
  }

  #publishNow(group: string): Promise<boolean> {
    return this.#publication !== null
      ? publishNow(this.#publication, group)
      : Promise.resolve(true);
  }

  #stagePublication(
    sql: SqlStorage,
    group: string,
    publication: Publication<Meta>
  ): void {
    if (this.#publication !== null) {
      stageWithin(this.#publication, sql, group, publication);
    }
  }

  /** A fresh version fences any in-flight publication, so the latest snapshot is written again. */
  #stageLatest(sql: SqlStorage, group: string): void {
    const row = readGroup(sql, this.#ownerChannel, group);

    if (!row) {
      return;
    }

    this.#stagePublication(
      sql,
      group,
      row.deleted === 1
        ? { deleted: { group, version: row.version } }
        : {
            snapshot: {
              group,
              version: row.version,
              coordinator: this.#coordinator,
              members: parseMembers<Meta>(row),
            },
          }
    );
  }

  /**
   * Members that entered a channel's role receive its current value; a changed
   * value goes to every member in the role. Members that left lose their
   * pending delivery.
   */
  #stageDeliveries(
    sql: SqlStorage,
    group: string,
    topologyVersion: number,
    before: readonly TopologyMember<Meta>[],
    after: readonly TopologyMember<Meta>[],
    changed: ReadonlySet<string>
  ): void {
    const values = new Map(
      readStates(sql, this.#ownerChannel, group).map((row) => [
        row.channel,
        row.value,
      ])
    );

    for (const [name, channel] of this.#channels) {
      const previous = new Set(
        before.flatMap((member) =>
          inRole(member, channel.role) ? [member.id] : []
        )
      );

      const targets = after.filter((member) => inRole(member, channel.role));
      const kept = new Set(targets.map(({ id }) => id));

      for (const id of previous) {
        if (!kept.has(id)) {
          discardWithin(channel.outbox, sql, deliveryKey(group, id));
        }
      }

      const value = values.get(name);

      if (value === undefined) {
        continue;
      }

      for (const member of targets) {
        if (!changed.has(name) && previous.has(member.id)) {
          continue;
        }

        stageWithin(channel.outbox, sql, deliveryKey(group, member.id), {
          group,
          member,
          topologyVersion,
          value: deserialize(value),
        });
      }
    }
  }
}

export type {
  TopologyRole,
  TopologyRetryOptions,
  TopologyStateUpdate,
  TopologyPublisher,
  TopologyChannel,
  DurabilityTopologyEvent,
  DurabilityTopologyConfig,
  TopologyCurrent,
  TopologyDraft,
} from './types.js';
