import * as v from 'valibot';
import { reportFailure } from '../shared/errors.ts';
import { isNonEmptyString } from '../shared/predicates.ts';
import type { DurableTable } from '../shared/storage.ts';

import type { Engine } from './engine.ts';

const pendingHeadRowSchema = v.object({
  pk: v.string(),
  channel: v.optional(v.string()),
  next_attempt_at: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type Participant = {
  table: DurableTable;
  runDue(now: number, info: AlarmInvocationInfo | undefined): Promise<void>;
  /** Earliest due time, for tables without `status` and `next_attempt_at` columns. */
  nextPendingAt?(sql: SqlStorage): number | null;
  /** Earliest work not already executing; active work still keeps its physical fallback. */
  nextTimerAt?(sql: SqlStorage): number | null;
  /**
   * True while the participant runs its own due work from an alarm invocation
   * it keeps open. The in-memory timer then ignores its pending time, which only
   * arms the physical alarm as the eviction fallback.
   */
  holding?(): boolean;
  hasWorkInFlight?(): boolean;
  /**
   * Stops the participant from starting work and resolves once the work it
   * has in flight has settled, for {@link Engine.destroy}. `abandoned` is
   * aborted with a {@link DurabilityDestroyedError} when destroy stops
   * waiting, as the running attempts are.
   */
  stop?(abandoned: AbortSignal): Promise<void>;
};

export type RegisteredSource = {
  name: string;
  nextPendingAt(sql: SqlStorage): number | null;
  waitingForPermit: boolean;
  runDue(now: number): Promise<void>;
  hasWorkInFlight?: never;
  stop?: never;
};

/** The channel every helper uses when it is not given one. */
export const defaultChannel = 'default';

/**
 * One helper instance's share of a table that several instances partition by
 * a `channel` column. Each runs only its own channel's due rows.
 */
export type ChannelParticipant = Participant & {
  channel: string;
  /** How errors name the helper, such as `An outbox`. */
  helper: string;
  /** Other tables carrying this capability's channel identity, such as its configuration. */
  channelTables?: readonly string[];
};

/** How long records of a channel no instance attached wait before they are looked at again. */
const unattachedChannelRetryMs = 60_000;

const channelRowSchema = v.object({ channel: v.string() });

export const activeKey = (channel: string | undefined, key: string): string =>
  JSON.stringify([channel ?? null, key]);

/** Rejects a channel name a helper would otherwise store rows under. */
export const assertChannel = (helperName: string, channel: string): string => {
  if (!isNonEmptyString(channel)) {
    throw new TypeError(`${helperName} channel must be a non-empty string`);
  }

  return channel;
};

type PendingTimes = {
  physical: number | null;
  timer: number | null;
};

const earliestOf = (times: Iterable<PendingTimes>): PendingTimes => {
  let physical: number | null = null;
  let timer: number | null = null;

  for (const next of times) {
    if (next.physical !== null) {
      physical = Math.min(physical ?? Infinity, next.physical);
    }

    if (next.timer !== null) {
      timer = Math.min(timer ?? Infinity, next.timer);
    }
  }

  return { physical, timer };
};

export class ChannelParticipants {
  private readonly channelsByTable = new Map<
    string,
    Map<string, ChannelParticipant>
  >();
  private readonly reportedMissingChannels = new Set<string>();
  // Keys whose attempt is currently executing, per table. The in-memory timer
  // skips these so a still-due active row cannot drive a zero-delay timer loop.
  private readonly activeByTable = new Map<string, Set<string>>();

  constructor(
    private readonly engine: Pick<
      Engine,
      'sql' | 'register' | 'claimChannel' | 'transaction'
    >,
    private readonly participants: readonly (Participant | RegisteredSource)[]
  ) {}

  registerChannel(participant: ChannelParticipant): void {
    const { table, channel, helper } = participant;
    let channels = this.channelsByTable.get(table.name);

    if (!channels) {
      const created = new Map<string, ChannelParticipant>();
      this.engine.register({
        table: { name: table.name, key: table.key },
        runDue: async (now, invocation) => {
          await this.postponeUnattachedChannels(table, created);
          await Promise.all(
            [...created.values()].map((attached) =>
              attached.runDue(now, invocation)
            )
          );
        },
        hasWorkInFlight: () =>
          [...created.values()].some((attached) =>
            attached.hasWorkInFlight?.()
          ),
        stop: async (abandoned) => {
          await Promise.all(
            [...created.values()].map((attached) => attached.stop?.(abandoned))
          );
        },
      });
      this.channelsByTable.set(table.name, created);
      channels = created;
    }

    this.engine.claimChannel(table.name, channel, helper);
    channels.set(channel, {
      ...participant,
      table: { ...table, channel },
    });
  }
  /**
   * Due rows of a channel no instance attached, such as one a deploy removed
   * or a library not yet constructed, would keep the alarm awake forever. They
   * are kept and looked at again later, since their owner may return.
   */
  private async postponeUnattachedChannels(
    table: DurableTable,
    channels: ReadonlyMap<string, ChannelParticipant>
  ): Promise<void> {
    const now = Date.now();

    const customTiming = [...channels.values()].some(
      (participant) => participant.nextPendingAt !== undefined
    );

    const channelTables = new Set([
      table.name,
      ...[...channels.values()].flatMap(
        (participant) => participant.channelTables ?? []
      ),
    ]);

    const query = customTiming
      ? [...channelTables]
          .map((name) => `SELECT channel FROM ${name}`)
          .join(' UNION ')
      : `SELECT DISTINCT channel FROM ${table.name}
         WHERE status = 'pending' AND next_attempt_at <= ?`;

    const unattached = v
      .parse(
        v.array(channelRowSchema),
        this.engine.sql.exec(query, ...(customTiming ? [] : [now])).toArray()
      )
      .map((row) => row.channel)
      .filter((channel) => !channels.has(channel));

    if (unattached.length === 0) {
      return;
    }

    for (const channel of unattached) {
      const identity = JSON.stringify([table.name, channel]);

      if (customTiming && this.reportedMissingChannels.has(identity)) {
        continue;
      }

      this.reportedMissingChannels.add(identity);
      reportFailure(
        'durability.channel_missing',
        { table: table.name, channel },
        new Error(
          `Channel "${channel}" of ${table.name} has no helper attached; retaining its records`
        )
      );
    }

    // Custom timing may represent leases or recurring configurations, not pending
    // attempts. Retain those records unchanged until their channel returns.
    if (customTiming) {
      return;
    }

    await this.engine.transaction((sql) => {
      for (const channel of unattached) {
        sql.exec(
          `UPDATE ${table.name} SET next_attempt_at = ?
           WHERE channel = ? AND status = 'pending' AND next_attempt_at <= ?`,
          now + unattachedChannelRetryMs,
          channel,
          now
        );
      }
    });
  }

  earliestPending(): PendingTimes {
    return earliestOf(
      this.participants.map((participant) => this.pendingTimes(participant))
    );
  }

  trackActive(table: string, key: string): void {
    let keys = this.activeByTable.get(table);

    if (!keys) {
      keys = new Set();
      this.activeByTable.set(table, keys);
    }

    keys.add(key);
  }

  releaseActive(table: string, key: string): void {
    const keys = this.activeByTable.get(table);

    if (!keys) {
      return;
    }

    keys.delete(key);

    if (keys.size === 0) {
      this.activeByTable.delete(table);
    }
  }

  /**
   * The earliest pending time for one participant: `physical` arms the physical
   * alarm (eviction fallback) and includes active work; `timer` drives the
   * in-memory timer and skips work that is already executing
   * so a still-due active row cannot re-fire a zero-delay timer in a loop.
   */
  private pendingTimes(
    participant: Participant | RegisteredSource
  ): PendingTimes {
    if ('name' in participant) {
      const due = participant.nextPendingAt(this.engine.sql);

      return {
        physical: due,
        timer: participant.waitingForPermit ? null : due,
      };
    }

    const channels = this.channelsByTable.get(participant.table.name);

    if (
      participant.table.channel === undefined &&
      channels !== undefined &&
      [...channels.values()].some(
        (channel) => channel.nextPendingAt !== undefined
      )
    ) {
      return earliestOf(
        [...channels.values()].map((channel) => this.pendingTimes(channel))
      );
    }

    if (participant.nextPendingAt) {
      const at = participant.nextPendingAt(this.engine.sql);

      if (at === null) {
        return { physical: null, timer: null };
      }

      return participant.holding?.()
        ? { physical: at, timer: null }
        : {
            physical: at,
            timer: participant.nextTimerAt
              ? participant.nextTimerAt(this.engine.sql)
              : at,
          };
    }

    const active = this.activeByTable.get(participant.table.name);
    const partitioned = this.channelsByTable.has(participant.table.name);
    const limit = (active?.size ?? 0) + 1;

    const rows = v.parse(
      v.array(pendingHeadRowSchema),
      this.engine.sql
        .exec(
          `SELECT ${participant.table.key} AS pk, next_attempt_at${partitioned ? ', channel' : ''}
           FROM ${participant.table.name}
           WHERE status = 'pending'
           ORDER BY next_attempt_at ASC
           LIMIT ?`,
          limit
        )
        .toArray()
    );

    const physical = rows[0]?.next_attempt_at ?? null;

    const eligible = rows.find(
      (row) => !active?.has(activeKey(row.channel, row.pk))
    );

    return { physical, timer: eligible?.next_attempt_at ?? null };
  }
}
