import * as v from 'valibot';
import { defaultChannel } from '../scheduler/index.js';
import { reportFailure } from '../shared/errors.js';
import type { DurabilityOutboxConfig, OutboxEntry } from '../outbox/index.js';
import { assertPositiveInteger } from '../shared/policy.js';
import type { Engine } from '../scheduler/index.js';
import {
  encodeSnapshot,
  type TopologyMember,
  type TopologySnapshot,
} from './snapshot.js';
import type {
  TopologyRetryOptions,
  TopologyStateUpdate,
  TopologyPublisher,
  TopologyChannel,
} from './types.js';

const outboxChannelPrefix = 'durability.topology';

// The default instance keeps the names it used before instance channels
// existed, so outbox rows staged by an older version are still delivered.
export const publicationChannelFor = (ownerChannel: string): string =>
  ownerChannel === defaultChannel
    ? outboxChannelPrefix
    : JSON.stringify([outboxChannelPrefix, ownerChannel, 'publication']);

export const stateChannelFor = (ownerChannel: string, state: string): string =>
  ownerChannel === defaultChannel
    ? `${outboxChannelPrefix}.${state}`
    : JSON.stringify([outboxChannelPrefix, ownerChannel, 'state', state]);

export type Publication<Meta> =
  | { snapshot: TopologySnapshot<Meta> }
  | { deleted: { group: string; version: number } };

export type Delivery<Meta> = {
  group: string;
  member: TopologyMember<Meta>;
  topologyVersion: number;
  value: unknown;
};

class TopologyTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Topology ${label} timed out after ${timeoutMs}ms`);
    this.name = 'TopologyTimeoutError';
  }
}

// setTimeout overflows past this, and the outbox enforces the same ceiling.
const defaultAttemptTimeoutMs = 30_000;
const maxTimeoutMs = 2 ** 31 - 1;

export const timeoutOf = (
  options: TopologyRetryOptions | undefined,
  fallback: TopologyRetryOptions
): number => {
  const timeoutMs =
    options?.attemptTimeoutMs ??
    fallback.attemptTimeoutMs ??
    defaultAttemptTimeoutMs;

  assertPositiveInteger('attemptTimeoutMs', timeoutMs);

  if (timeoutMs > maxTimeoutMs) {
    throw new RangeError(`attemptTimeoutMs must be at most ${maxTimeoutMs}`);
  }

  return timeoutMs;
};

/**
 * Each write or delivery has its own deadline inside a batch, so the outbox's
 * batch deadline only bounds the callback itself.
 */
export const outboxOptions = (
  timeoutMs: number,
  options: TopologyRetryOptions | undefined,
  fallback: TopologyRetryOptions
) => {
  const delay = options?.retries?.delay ?? fallback.retries?.delay;

  const outboxConfig: Pick<
    DurabilityOutboxConfig<unknown>,
    'attemptTimeoutMs' | 'retries'
  > = { attemptTimeoutMs: Math.min(timeoutMs * 2, maxTimeoutMs) };

  if (delay !== undefined) {
    outboxConfig.retries = { delay };
  }

  return outboxConfig;
};

/**
 * How long after its timeout an abandoned publisher write is assumed able to
 * land. KV has no conditional write, so some bound is required.
 */
const landingWindowMs = 5 * 60_000;

const forgetWrite = (
  sql: SqlStorage,
  ownerChannel: string,
  id: string
): void => {
  sql.exec(
    'DELETE FROM durability_topology_writes WHERE owner_channel = ? AND id = ?',
    ownerChannel,
    id
  );
};

/** Drops expired records and returns when the group's last outstanding write can no longer land. */
const outstandingWritesUntil = (
  sql: SqlStorage,
  ownerChannel: string,
  group: string,
  now: number
): number | undefined => {
  sql.exec(
    `DELETE FROM durability_topology_writes
     WHERE owner_channel = ? AND group_id = ? AND land_by <= ?`,
    ownerChannel,
    group,
    now
  );

  const { until } = v.parse(
    v.object({ until: v.nullable(v.pipe(v.number(), v.safeInteger())) }),
    sql
      .exec(
        `SELECT MAX(land_by) AS until FROM durability_topology_writes
           WHERE owner_channel = ? AND group_id = ?`,
        ownerChannel,
        group
      )
      .toArray()[0]
  );

  return until ?? undefined;
};

export class TopologyPublication<Meta> {
  readonly #engine: Engine;
  readonly #ownerChannel: string;
  readonly #stageLatest: (sql: SqlStorage, group: string) => void;

  constructor(
    engine: Engine,
    ownerChannel: string,
    stageLatest: (sql: SqlStorage, group: string) => void
  ) {
    this.#engine = engine;
    this.#ownerChannel = ownerChannel;
    this.#stageLatest = stageLatest;
  }

  /**
   * Every write is recorded before it starts and forgotten once it settles.
   * A record that outlives its write (a timeout, or eviction mid-write) means
   * an older snapshot may still land, so a newer write is not acknowledged
   * until that record's landing deadline passes and it has been written again.
   * Records live in storage, so this survives eviction.
   */
  async publishSnapshots(
    publisher: TopologyPublisher<Meta>,
    entries: OutboxEntry<Publication<Meta>>[],
    timeoutMs: number
  ): Promise<void> {
    const landBy = Date.now() + timeoutMs + landingWindowMs;

    const writes = entries.map((entry) => ({
      entry,
      id: crypto.randomUUID(),
    }));

    await this.#engine.transaction((sql) => {
      for (const { entry, id } of writes) {
        sql.exec(
          `INSERT INTO durability_topology_writes
             (owner_channel, id, group_id, land_by)
           VALUES (?, ?, ?, ?)`,
          this.#ownerChannel,
          id,
          entry.key,
          landBy
        );
      }
    });

    await Promise.all(
      writes.map(async ({ entry, id }) => {
        const publication = entry.value;

        const write = Promise.resolve().then(() =>
          'deleted' in publication
            ? publisher.delete(
                publication.deleted.group,
                publication.deleted.version
              )
            : publisher.write(
                publication.snapshot,
                encodeSnapshot(publication.snapshot)
              )
        );

        try {
          await this.#engine.timer.withTimeout(
            write,
            timeoutMs,
            () => new TopologyTimeoutError('publish', timeoutMs)
          );
        } catch (error) {
          if (error instanceof TopologyTimeoutError) {
            this.#settleLate(entry.key, id, write);
          } else {
            // A rejected write settled before any newer write of this group started.
            await this.#engine.transaction((sql) =>
              forgetWrite(sql, this.#ownerChannel, id)
            );
          }

          reportFailure(
            'durability.topology.publish_failed',
            { group: entry.key, attempt: entry.attempt },
            error
          );
          entry.retry();

          return;
        }

        const outstandingUntil = await this.#engine.transaction((sql) => {
          forgetWrite(sql, this.#ownerChannel, id);

          return outstandingWritesUntil(
            sql,
            this.#ownerChannel,
            entry.key,
            Date.now()
          );
        });

        if (outstandingUntil !== undefined) {
          entry.retry(Math.min(outstandingUntil - Date.now(), maxTimeoutMs));
        }
      })
    );
  }

  /**
   * An abandoned write that settles while this isolate lives may have landed
   * over a newer one: forget it and restage the latest snapshot together. If
   * the isolate dies first, its record makes the next publication wait instead.
   */
  #settleLate(group: string, id: string, write: Promise<unknown>): void {
    const onError = (cause: unknown) =>
      reportFailure('durability.topology.restage_failed', { group }, cause);

    const settled = write
      .then(
        () => undefined,
        () => undefined
      )
      .then(() =>
        this.#engine.transaction((sql) => {
          forgetWrite(sql, this.#ownerChannel, id);
          this.#stageLatest(sql, group);
        })
      )
      .catch(onError);

    this.#engine.waitUntil(settled, onError);
  }

  async deliver(
    name: string,
    channel: TopologyChannel<unknown, Meta>,
    entries: OutboxEntry<Delivery<Meta>>[],
    timeoutMs: number
  ): Promise<void> {
    await Promise.all(
      entries.map(async (entry) => {
        const { group, member, topologyVersion, value } = entry.value;

        const update: TopologyStateUpdate<unknown> = {
          group,
          channel: name,
          version: entry.version,
          topologyVersion,
          value,
        };

        try {
          // Members ignore versions they have passed, so an abandoned delivery landing late is harmless.
          await this.#engine.timer.withTimeout(
            Promise.resolve().then(() => channel.deliver(member, update)),
            timeoutMs,
            () => new TopologyTimeoutError('delivery', timeoutMs)
          );
        } catch (error) {
          reportFailure(
            'durability.topology.delivery_failed',
            { group, channel: name, member: member.id, attempt: entry.attempt },
            error
          );
          entry.retry();
        }
      })
    );
  }
}
