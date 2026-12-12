import * as v from 'valibot';
import { traceMethods } from '../dev.js';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../migrations.js';
import { isNonEmptyString } from '../predicates.js';
import {
  defaultChannel,
  engineFor,
  type Engine,
  type SchedulerAttachment,
} from '../scheduler/index.js';
import { deserialize, jsonSchema, type Json } from '../serialization.js';
import { tableOwner } from '../storage.js';
import { durabilityShardMigrations } from './migrations.js';

export type ShardSide = 'left' | 'right';

export type ShardPartitionPhase = 'export' | 'settle';

export type ShardPartitionDecision = 'left' | 'right' | 'drop';

export type ShardAlarmDecision =
  | { readonly action: 'keep' }
  | { readonly action: 'drop' }
  | { readonly action: 'reschedule'; readonly at: number };

export type ReconciledShardAlarm = {
  readonly name: string;
  readonly channel?: string;
  /** Epoch ms to arm the named alarm at, or `null` to cancel/drop it. */
  readonly at: number | null;
};

export type ShardPartitionContext<TSplitPoint> = {
  readonly side: ShardSide;
  /**
   * `'export'` during `exportRightSlice()` on L before user tables are pruned;
   * `'settle'` during `settleRight()`, `importRightSlice()`, and `commitLeft()`
   * after user tables only contain `side`'s surviving rows.
   */
  readonly phase: ShardPartitionPhase;
  readonly splitId: string;
  readonly splitPoint: TSplitPoint;
  readonly sql: SqlStorage;
};

export type PartitionableCall = {
  readonly channel: string;
  readonly id: string;
  readonly operation: string;
  readonly payload: Json | undefined;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly attempt: number;
  readonly nextAttemptAt: number;
  readonly generationId: string;
  readonly createdAt: number;
};

export type PartitionableAlarm = {
  readonly channel: string;
  readonly name: string;
  readonly status: 'pending' | 'failed';
  readonly scheduledAt: number;
  readonly nextAttemptAt: number;
  readonly attempt: number;
  readonly generationId: string;
  readonly createdAt: number;
};

export type PartitionableOutboxEntry = {
  readonly id: string;
  readonly channel: string;
  readonly entryKey: string;
  readonly version: number;
  readonly payload: Json | undefined;
  readonly status: 'pending';
  readonly attempt: number;
  readonly nextAttemptAt: number;
  readonly generationId: string;
  readonly createdAt: number;
};

export type PartitionableSocketEvent = {
  readonly channel: string;
  readonly seq: number;
  readonly name: string;
  readonly payload: Json | undefined;
  readonly createdAt: number;
};

export type ClaimedCallKey = {
  readonly channel: string;
  readonly id: string;
};

export type ClaimedByRight = {
  readonly callKeys: readonly ClaimedCallKey[];
  readonly outboxIds: readonly string[];
};

export type ExportedCallRow = {
  readonly channel: string;
  readonly id: string;
  readonly operation: string;
  readonly payloadText: string;
  readonly status: 'pending' | 'completed' | 'failed';
  readonly resultText: string | null;
  readonly attempt: number;
  readonly nextAttemptAt: number;
  readonly lastError: string | null;
  readonly lastErrorName: string | null;
  readonly completedAt: number | null;
  readonly generationId: string;
  readonly createdAt: number;
};

export type ExportedMemoRow = {
  readonly owner: string;
  readonly key: string;
  readonly generationId: string;
  readonly memoKey: string;
  readonly resultText: string;
};

export type ExportedOutboxRow = {
  readonly id: string;
  readonly channel: string;
  readonly entryKey: string;
  readonly version: number;
  readonly payloadText: string;
  readonly status: 'pending';
  readonly attempt: number;
  readonly nextAttemptAt: number;
  readonly lastError: string | null;
  readonly lastErrorName: string | null;
  readonly createdAt: number;
  readonly generationId: string;
};

export type ExportedSocketEventRow = {
  readonly channel: string;
  readonly seq: number;
  readonly name: string;
  readonly payloadText: string;
  readonly createdAt: number;
};

export type RightShardSlice = {
  readonly calls: readonly ExportedCallRow[];
  readonly memos: readonly ExportedMemoRow[];
  readonly outbox: readonly ExportedOutboxRow[];
  readonly outboxNextVersion: number | null;
  readonly socketEvents: readonly ExportedSocketEventRow[];
};

export type ShardMetaSnapshot = {
  readonly ownerDoId: string;
  readonly status: 'active' | 'splitting';
  readonly splitId: string | null;
  readonly settledSplitId: string | null;
};

export type SettleRightResult = {
  readonly settled: boolean;
  readonly alreadySettled: boolean;
  readonly claimedByRight: ClaimedByRight;
  readonly nextAlarmAt: number | null;
};

export type CommitLeftResult = {
  readonly committed: boolean;
  readonly nextAlarmAt: number | null;
};

export type DurabilityShardPartitionHooks<TSplitPoint> = {
  /** Decides ownership of each row in `durability_calls` (memos follow automatically). */
  readonly calls?: (
    call: PartitionableCall,
    ctx: ShardPartitionContext<TSplitPoint>
  ) => ShardPartitionDecision;
  /** Decides fate of each existing row in `durability_alarms`. */
  readonly alarms?: (
    alarm: PartitionableAlarm,
    ctx: ShardPartitionContext<TSplitPoint>
  ) => ShardAlarmDecision;
  /** Decides ownership of each pending row in `durability_outbox`. */
  readonly outbox?: (
    entry: PartitionableOutboxEntry,
    ctx: ShardPartitionContext<TSplitPoint>
  ) => ShardPartitionDecision;
  /** Decides ownership of each row in `durability_socket_events`. */
  readonly socketEvents?: (
    event: PartitionableSocketEvent,
    ctx: ShardPartitionContext<TSplitPoint>
  ) => ShardPartitionDecision;
};

export type DurabilityShardConfig<TSplitPoint> = SchedulerAttachment & {
  /**
   * Stable ID of this Durable Object (typically `this.ctx.id.toString()`).
   * Optional when the attached context carries `id`, as `DurableObjectState` does.
   */
  readonly selfId?: string;
  /**
   * Optional user-table pruner executed inside the same storage transaction
   * BEFORE `partition` and `reconcileAlarms` closures run.
   */
  readonly pruneUserData?: (ctx: ShardPartitionContext<TSplitPoint>) => void;
  /** Per-capability closures to decide what `durability_*` rows stay vs go. */
  readonly partition?: DurabilityShardPartitionHooks<TSplitPoint>;
  /**
   * Derives named alarms from surviving user tables after partition/prune.
   * Works identically on both snapshot-clone and logical-copy splits.
   */
  readonly reconcileAlarms?: (
    ctx: ShardPartitionContext<TSplitPoint>
  ) => readonly ReconciledShardAlarm[];
};

export const emptyClaimedByRight: ClaimedByRight = {
  callKeys: [],
  outboxIds: [],
};

export const emptyRightShardSlice: RightShardSlice = {
  calls: [],
  memos: [],
  outbox: [],
  outboxNextVersion: null,
  socketEvents: [],
};

const nonNegativeInt = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const ownerRowSchema = v.object({
  owner_do_id: v.string(),
});

const shardMetaRowSchema = v.object({
  owner_do_id: v.string(),
  status: v.picklist(['active', 'splitting']),
  split_id: v.nullable(v.string()),
  settled_split_id: v.nullable(v.string()),
});

const tableNameRowSchema = v.object({
  name: v.string(),
});

const columnInfoRowSchema = v.object({
  name: v.string(),
});

const callRowSchema = v.object({
  id: v.string(),
  operation: v.string(),
  payload: v.string(),
  status: v.picklist(['pending', 'completed', 'failed']),
  result: v.optional(v.nullable(v.string()), null),
  attempt: nonNegativeInt,
  next_attempt_at: nonNegativeInt,
  last_error: v.optional(v.nullable(v.string()), null),
  last_error_name: v.optional(v.nullable(v.string()), null),
  completed_at: v.optional(v.nullable(nonNegativeInt), null),
  generation_id: v.optional(v.string(), 'legacy'),
  created_at: v.optional(nonNegativeInt, 0),
  channel: v.optional(v.string(), defaultChannel),
});

const callKeyRowSchema = v.object({
  id: v.string(),
  channel: v.optional(v.string(), defaultChannel),
});

const memoRowSchema = v.object({
  owner: v.string(),
  key: v.string(),
  generation_id: v.string(),
  memo_key: v.string(),
  result: v.string(),
});

const alarmRowSchema = v.object({
  name: v.string(),
  channel: v.optional(v.string(), defaultChannel),
  generation_id: v.string(),
  status: v.picklist(['pending', 'failed']),
  scheduled_at: nonNegativeInt,
  next_attempt_at: nonNegativeInt,
  attempt: nonNegativeInt,
  created_at: v.optional(nonNegativeInt, 0),
});

const outboxRowSchema = v.object({
  id: v.string(),
  channel: v.string(),
  entry_key: v.string(),
  version: nonNegativeInt,
  payload: v.string(),
  status: v.literal('pending'),
  attempt: nonNegativeInt,
  next_attempt_at: nonNegativeInt,
  last_error: v.optional(v.nullable(v.string()), null),
  last_error_name: v.optional(v.nullable(v.string()), null),
  created_at: nonNegativeInt,
  generation_id: v.string(),
});

const outboxIdRowSchema = v.object({
  id: v.string(),
});

const outboxSeqRowSchema = v.object({
  next_version: nonNegativeInt,
});

const socketEventRowSchema = v.object({
  channel: v.optional(v.string(), defaultChannel),
  seq: nonNegativeInt,
  name: v.string(),
  payload: v.string(),
  created_at: nonNegativeInt,
});

const nextAttemptRowSchema = v.object({
  next_at: v.nullable(nonNegativeInt),
});

const callKeyToken = (channel: string, id: string): string =>
  JSON.stringify([channel, id]);

const decodePayload = (raw: string): Json | undefined => {
  try {
    return deserialize(raw);
  } catch {
    try {
      return v.parse(jsonSchema, JSON.parse(raw));
    } catch {
      return raw;
    }
  }
};

const existingTables = (sql: SqlStorage): Set<string> => {
  const rows = v.parse(
    v.array(tableNameRowSchema),
    sql
      .exec(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN (
           'durability_calls',
           'durability_memos',
           'durability_alarms',
           'durability_outbox',
           'durability_outbox_seq',
           'durability_socket_events'
         )`
      )
      .toArray()
  );

  return new Set(rows.map((row) => row.name));
};

const tableHasColumn = (
  sql: SqlStorage,
  table: string,
  column: string
): boolean => {
  const rows = v.parse(
    v.array(columnInfoRowSchema),
    sql.exec(`SELECT name FROM pragma_table_info('${table}')`).toArray()
  );

  return rows.some((row) => row.name === column);
};

const earliestPendingAttemptAt = (sql: SqlStorage): number | null => {
  const tables = existingTables(sql);
  let earliest: number | null = null;

  const consider = (table: string): void => {
    const row = v.parse(
      nextAttemptRowSchema,
      sql
        .exec(
          `SELECT MIN(next_attempt_at) AS next_at FROM ${table} WHERE status = 'pending'`
        )
        .one()
    );

    if (row.next_at !== null && (earliest === null || row.next_at < earliest)) {
      earliest = row.next_at;
    }
  };

  if (tables.has('durability_calls')) {
    consider('durability_calls');
  }

  if (tables.has('durability_alarms')) {
    consider('durability_alarms');
  }

  if (tables.has('durability_outbox')) {
    consider('durability_outbox');
  }

  return earliest;
};

const deleteNamedAlarm = (
  sql: SqlStorage,
  hasChannel: boolean,
  hasMemos: boolean,
  channel: string,
  name: string
): void => {
  if (hasChannel) {
    sql.exec(
      'DELETE FROM durability_alarms WHERE channel = ? AND name = ?',
      channel,
      name
    );
  } else {
    sql.exec('DELETE FROM durability_alarms WHERE name = ?', name);
  }

  if (hasMemos) {
    sql.exec(
      'DELETE FROM durability_memos WHERE owner = ? AND key = ?',
      tableOwner({ name: 'durability_alarms', key: 'name', channel }),
      name
    );
  }
};

const upsertNamedAlarm = (
  sql: SqlStorage,
  hasChannel: boolean,
  channel: string,
  name: string,
  scheduledAt: number,
  nowMs: number
): void => {
  const generationId = crypto.randomUUID();

  if (hasChannel) {
    sql.exec(
      `INSERT INTO durability_alarms
         (name, channel, generation_id, status, scheduled_at,
          next_attempt_at, attempt, last_error, last_error_name, created_at)
       VALUES (?, ?, ?, 'pending', ?, ?, 0, NULL, NULL, ?)
       ON CONFLICT(channel, name) DO UPDATE SET
         generation_id = excluded.generation_id,
         status = 'pending',
         scheduled_at = excluded.scheduled_at,
         next_attempt_at = excluded.next_attempt_at,
         attempt = 0,
         last_error = NULL,
         last_error_name = NULL,
         created_at = excluded.created_at`,
      name,
      channel,
      generationId,
      scheduledAt,
      scheduledAt,
      nowMs
    );
  } else {
    sql.exec(
      `INSERT INTO durability_alarms
         (name, generation_id, status, scheduled_at,
          next_attempt_at, attempt, last_error, last_error_name, created_at)
       VALUES (?, ?, 'pending', ?, ?, 0, NULL, NULL, ?)
       ON CONFLICT(name) DO UPDATE SET
         generation_id = excluded.generation_id,
         status = 'pending',
         scheduled_at = excluded.scheduled_at,
         next_attempt_at = excluded.next_attempt_at,
         attempt = 0,
         last_error = NULL,
         last_error_name = NULL,
         created_at = excluded.created_at`,
      name,
      generationId,
      scheduledAt,
      scheduledAt,
      nowMs
    );
  }
};

/**
 * Experimental. Coordinates Durable Object shard splits across durability's
 * SQLite tables (`durability_calls`, `durability_memos`, `durability_alarms`,
 * `durability_outbox`, `durability_socket_events`) with zero-race snapshot
 * clone fencing, deterministic `claimedByRight` handoff, and post-prune named
 * alarm reconciliation.
 */
export class DurabilityShard<TSplitPoint = Uint8Array> {
  readonly #engine: Engine;
  readonly #selfId: string;
  readonly #pruneUserData:
    | ((ctx: ShardPartitionContext<TSplitPoint>) => void)
    | undefined;
  readonly #partition: DurabilityShardPartitionHooks<TSplitPoint>;
  readonly #reconcileAlarms:
    | ((
        ctx: ShardPartitionContext<TSplitPoint>
      ) => readonly ReconciledShardAlarm[])
    | undefined;

  constructor(config: DurabilityShardConfig<TSplitPoint>) {
    const engine = engineFor(config);
    const resolvedSelfId = config.selfId ?? engine.objectId();

    if (!isNonEmptyString(resolvedSelfId)) {
      throw new TypeError(
        'DurabilityShard requires a non-empty selfId or a context with id'
      );
    }

    engine.claimChannel('shard', defaultChannel, 'DurabilityShard');
    engine.migrateSchema('shard', durabilityShardMigrations);

    this.#engine = engine;
    this.#selfId = resolvedSelfId;
    this.#pruneUserData = config.pruneUserData;
    this.#partition = config.partition ?? {};
    this.#reconcileAlarms = config.reconcileAlarms;

    // Read-only fast path so cold read wakes never take a SQLite write lock.
    const hasMetaRow =
      engine.sql
        .exec('SELECT 1 FROM durability_shard_meta WHERE id = 1 LIMIT 1')
        .toArray().length > 0;

    if (!hasMetaRow) {
      engine.transactionSync((sql) => {
        sql.exec(
          `INSERT OR IGNORE INTO durability_shard_meta
             (id, owner_do_id, status, split_id, settled_split_id)
           VALUES (1, ?, 'active', NULL, NULL)`,
          this.#selfId
        );
      });
    }

    engine.registerAlarmGuard(() => !this.isUnsettledClone());
  }

  /** Applies or reverts the `durability_shard_meta` schema; see {@link migrateCapability}. */
  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'shard',
      durabilityShardMigrations,
      target
    );
  }

  /**
   * Returns `true` iff this Durable Object booted from another object's
   * verbatim SQLite snapshot (`owner_do_id !== selfId`) and has not settled yet.
   */
  isUnsettledClone(): boolean {
    const rows = v.parse(
      v.array(ownerRowSchema),
      this.#engine.sql
        .exec('SELECT owner_do_id FROM durability_shard_meta WHERE id = 1')
        .toArray()
    );

    const first = rows[0];

    return first !== undefined && first.owner_do_id !== this.#selfId;
  }

  /** Current shard split metadata (`ownerDoId`, `status`, `splitId`, `settledSplitId`). */
  meta(): ShardMetaSnapshot {
    const row = v.parse(
      shardMetaRowSchema,
      this.#engine.sql
        .exec(
          'SELECT owner_do_id, status, split_id, settled_split_id FROM durability_shard_meta WHERE id = 1'
        )
        .one()
    );

    return {
      ownerDoId: row.owner_do_id,
      status: row.status,
      splitId: row.split_id,
      settledSplitId: row.settled_split_id,
    };
  }

  /**
   * Clone-safe `alarm()` wrapper around the attached scheduler. Returns
   * `false` (and clears the inherited physical alarm) when invoked on an
   * unsettled SQLite snapshot clone; otherwise runs due work and returns `true`.
   */
  async alarm(info?: AlarmInvocationInfo): Promise<boolean> {
    if (this.isUnsettledClone()) {
      await this.#engine.alarm(info);

      return false;
    }

    await this.#engine.alarm(info);

    return true;
  }

  /**
   * Phase 1 on L: stamps `owner_do_id = selfId`, `status = 'splitting'`, and
   * `split_id`. Call before snapshotting SQLite so any clone booting as R
   * immediately observes `isUnsettledClone() === true`.
   */
  beginSplit(splitId: string): void {
    if (!isNonEmptyString(splitId)) {
      throw new TypeError('splitId must be a non-empty string');
    }

    if (this.isUnsettledClone()) {
      return;
    }

    this.#engine.transactionSync((sql) => {
      sql.exec(
        `UPDATE durability_shard_meta
         SET owner_do_id = ?, status = 'splitting', split_id = ?
         WHERE id = 1`,
        this.#selfId,
        splitId
      );
    });
  }

  /** Aborts an in-flight split on L cleanly without losing any durability rows. */
  abortSplit(splitId?: string): void {
    if (this.isUnsettledClone()) {
      return;
    }

    this.#engine.transactionSync((sql) => {
      if (splitId !== undefined) {
        sql.exec(
          `UPDATE durability_shard_meta
           SET status = 'active', split_id = NULL
           WHERE id = 1 AND split_id = ?`,
          splitId
        );
      } else {
        sql.exec(
          `UPDATE durability_shard_meta
           SET status = 'active', split_id = NULL
           WHERE id = 1`
        );
      }
    });
  }

  /**
   * Logical-copy Phase 2a on L: exports every durability row classified as
   * `'right'` (plus its owning memos and the `durability_outbox_seq` version
   * floor) without mutating L yet.
   */
  exportRightSlice(opts: {
    readonly splitId: string;
    readonly splitPoint: TSplitPoint;
  }): RightShardSlice {
    if (this.isUnsettledClone()) {
      return emptyRightShardSlice;
    }

    return this.#engine.transactionSync((sql) => {
      const tables = existingTables(sql);

      const ctx: ShardPartitionContext<TSplitPoint> = {
        side: 'right',
        phase: 'export',
        splitId: opts.splitId,
        splitPoint: opts.splitPoint,
        sql,
      };

      const exportedCalls: ExportedCallRow[] = [];
      const exportedMemos: ExportedMemoRow[] = [];
      const hasMemos = tables.has('durability_memos');

      if (tables.has('durability_calls')) {
        const rows = v.parse(
          v.array(callRowSchema),
          sql.exec('SELECT * FROM durability_calls').toArray()
        );

        for (const row of rows) {
          const view: PartitionableCall = {
            channel: row.channel,
            id: row.id,
            operation: row.operation,
            payload: decodePayload(row.payload),
            status: row.status,
            attempt: row.attempt,
            nextAttemptAt: row.next_attempt_at,
            generationId: row.generation_id,
            createdAt: row.created_at,
          };

          const decision = this.#partition.calls?.(view, ctx) ?? 'drop';

          if (decision === 'right') {
            exportedCalls.push({
              channel: row.channel,
              id: row.id,
              operation: row.operation,
              payloadText: row.payload,
              status: row.status,
              resultText: row.result,
              attempt: row.attempt,
              nextAttemptAt: row.next_attempt_at,
              lastError: row.last_error,
              lastErrorName: row.last_error_name,
              completedAt: row.completed_at,
              generationId: row.generation_id,
              createdAt: row.created_at,
            });

            if (hasMemos) {
              const owner = tableOwner({
                name: 'durability_calls',
                key: 'id',
                channel: row.channel,
              });

              const memoRows = v.parse(
                v.array(memoRowSchema),
                sql
                  .exec(
                    `SELECT owner, key, generation_id, memo_key, result
                     FROM durability_memos
                     WHERE owner = ? AND key = ? AND generation_id = ?`,
                    owner,
                    row.id,
                    row.generation_id
                  )
                  .toArray()
              );

              for (const memo of memoRows) {
                exportedMemos.push({
                  owner: memo.owner,
                  key: memo.key,
                  generationId: memo.generation_id,
                  memoKey: memo.memo_key,
                  resultText: memo.result,
                });
              }
            }
          }
        }
      }

      const exportedOutbox: ExportedOutboxRow[] = [];
      let outboxNextVersion: number | null = null;

      if (tables.has('durability_outbox')) {
        const rows = v.parse(
          v.array(outboxRowSchema),
          sql.exec('SELECT * FROM durability_outbox').toArray()
        );

        for (const row of rows) {
          const view: PartitionableOutboxEntry = {
            id: row.id,
            channel: row.channel,
            entryKey: row.entry_key,
            version: row.version,
            payload: decodePayload(row.payload),
            status: 'pending',
            attempt: row.attempt,
            nextAttemptAt: row.next_attempt_at,
            generationId: row.generation_id,
            createdAt: row.created_at,
          };

          const decision = this.#partition.outbox?.(view, ctx) ?? 'drop';

          if (decision === 'right') {
            exportedOutbox.push({
              id: row.id,
              channel: row.channel,
              entryKey: row.entry_key,
              version: row.version,
              payloadText: row.payload,
              status: 'pending',
              attempt: row.attempt,
              nextAttemptAt: row.next_attempt_at,
              lastError: row.last_error,
              lastErrorName: row.last_error_name,
              createdAt: row.created_at,
              generationId: row.generation_id,
            });

            if (hasMemos) {
              const owner = tableOwner({
                name: 'durability_outbox',
                key: 'id',
                channel: row.channel,
              });

              const memoRows = v.parse(
                v.array(memoRowSchema),
                sql
                  .exec(
                    `SELECT owner, key, generation_id, memo_key, result
                     FROM durability_memos
                     WHERE owner = ? AND key = ? AND generation_id = ?`,
                    owner,
                    row.id,
                    row.generation_id
                  )
                  .toArray()
              );

              for (const memo of memoRows) {
                exportedMemos.push({
                  owner: memo.owner,
                  key: memo.key,
                  generationId: memo.generation_id,
                  memoKey: memo.memo_key,
                  resultText: memo.result,
                });
              }
            }
          }
        }
      }

      if (tables.has('durability_outbox_seq')) {
        const seqRows = v.parse(
          v.array(outboxSeqRowSchema),
          sql
            .exec('SELECT next_version FROM durability_outbox_seq WHERE id = 1')
            .toArray()
        );

        const first = seqRows[0];

        if (first !== undefined) {
          outboxNextVersion = first.next_version;
        }
      }

      const exportedSocketEvents: ExportedSocketEventRow[] = [];

      if (tables.has('durability_socket_events')) {
        const rows = v.parse(
          v.array(socketEventRowSchema),
          sql.exec('SELECT * FROM durability_socket_events').toArray()
        );

        for (const row of rows) {
          const view: PartitionableSocketEvent = {
            channel: row.channel,
            seq: row.seq,
            name: row.name,
            payload: decodePayload(row.payload),
            createdAt: row.created_at,
          };

          const decision = this.#partition.socketEvents?.(view, ctx) ?? 'drop';

          if (decision === 'right') {
            exportedSocketEvents.push({
              channel: row.channel,
              seq: row.seq,
              name: row.name,
              payloadText: row.payload,
              createdAt: row.created_at,
            });
          }
        }
      }

      return {
        calls: exportedCalls,
        memos: exportedMemos,
        outbox: exportedOutbox,
        outboxNextVersion,
        socketEvents: exportedSocketEvents,
      };
    });
  }

  /**
   * Snapshot-clone Phase 2b on R: atomically prunes user data, partitions cloned
   * `durability_*` rows via user closures, re-derives alarms from surviving user
   * data, stamps `owner_do_id = selfId`, and reconciles R's scheduler alarm.
   *
   * Idempotent: repeated calls with the same `splitId` return `alreadySettled: true`.
   */
  async settleRight(opts: {
    readonly splitId: string;
    readonly splitPoint: TSplitPoint;
  }): Promise<SettleRightResult> {
    return this.#engine.transaction((sql): SettleRightResult => {
      const current = this.meta();

      if (
        current.ownerDoId === this.#selfId &&
        current.settledSplitId === opts.splitId
      ) {
        return {
          settled: true,
          alreadySettled: true,
          claimedByRight: this.#collectOwnedClaimKeys(sql),
          nextAlarmAt: earliestPendingAttemptAt(sql),
        };
      }

      const ctx: ShardPartitionContext<TSplitPoint> = {
        side: 'right',
        phase: 'settle',
        splitId: opts.splitId,
        splitPoint: opts.splitPoint,
        sql,
      };

      // Prune user tables first so partition and alarm closures read only R's surviving rows.
      this.#pruneUserData?.(ctx);

      const claimedByRight = this.#partitionLocalTables(ctx, null);

      this.#applyReconciledAlarms(ctx);

      // Flip owner_do_id last so a rolled-back transaction keeps the clone fenced.
      sql.exec(
        `UPDATE durability_shard_meta
         SET owner_do_id = ?, status = 'active', split_id = NULL, settled_split_id = ?
         WHERE id = 1`,
        this.#selfId,
        opts.splitId
      );

      return {
        settled: true,
        alreadySettled: false,
        claimedByRight,
        nextAlarmAt: earliestPendingAttemptAt(sql),
      };
    });
  }

  /**
   * Logical-copy Phase 2b on R: imports the exported right slice from L, runs
   * `reconcileAlarms` against R's user SQLite, stamps `owner_do_id = selfId`,
   * and reconciles R's scheduler alarm. Idempotent on `splitId`.
   */
  async importRightSlice(opts: {
    readonly splitId: string;
    readonly splitPoint: TSplitPoint;
    readonly slice: RightShardSlice;
  }): Promise<SettleRightResult> {
    if (this.isUnsettledClone()) {
      return {
        settled: false,
        alreadySettled: false,
        claimedByRight: emptyClaimedByRight,
        nextAlarmAt: null,
      };
    }

    return this.#engine.transaction((sql): SettleRightResult => {
      const current = this.meta();

      if (
        current.ownerDoId === this.#selfId &&
        current.settledSplitId === opts.splitId
      ) {
        return {
          settled: true,
          alreadySettled: true,
          claimedByRight: this.#collectOwnedClaimKeys(sql),
          nextAlarmAt: earliestPendingAttemptAt(sql),
        };
      }

      const tables = existingTables(sql);
      const callKeys: ClaimedCallKey[] = [];
      const outboxIds: string[] = [];

      if (tables.has('durability_calls') && opts.slice.calls.length > 0) {
        const hasChannel = tableHasColumn(sql, 'durability_calls', 'channel');

        for (const row of opts.slice.calls) {
          if (hasChannel) {
            sql.exec(
              `INSERT OR IGNORE INTO durability_calls
                 (id, operation, payload, status, result, attempt, next_attempt_at,
                  last_error, last_error_name, completed_at, generation_id, created_at, channel)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              row.id,
              row.operation,
              row.payloadText,
              row.status,
              row.resultText,
              row.attempt,
              row.nextAttemptAt,
              row.lastError,
              row.lastErrorName,
              row.completedAt,
              row.generationId,
              row.createdAt,
              row.channel
            );
          } else {
            sql.exec(
              `INSERT OR IGNORE INTO durability_calls
                 (id, operation, payload, status, result, attempt, next_attempt_at,
                  last_error, last_error_name, completed_at, generation_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              row.id,
              row.operation,
              row.payloadText,
              row.status,
              row.resultText,
              row.attempt,
              row.nextAttemptAt,
              row.lastError,
              row.lastErrorName,
              row.completedAt,
              row.generationId,
              row.createdAt
            );
          }

          callKeys.push({ channel: row.channel, id: row.id });
        }
      }

      if (tables.has('durability_memos') && opts.slice.memos.length > 0) {
        for (const memo of opts.slice.memos) {
          sql.exec(
            `INSERT OR IGNORE INTO durability_memos
               (owner, key, generation_id, memo_key, result)
             VALUES (?, ?, ?, ?, ?)`,
            memo.owner,
            memo.key,
            memo.generationId,
            memo.memoKey,
            memo.resultText
          );
        }
      }

      if (tables.has('durability_outbox') && opts.slice.outbox.length > 0) {
        for (const row of opts.slice.outbox) {
          sql.exec(
            `INSERT OR IGNORE INTO durability_outbox
               (id, channel, entry_key, version, payload, status, attempt,
                next_attempt_at, last_error, last_error_name, created_at, generation_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            row.channel,
            row.entryKey,
            row.version,
            row.payloadText,
            row.status,
            row.attempt,
            row.nextAttemptAt,
            row.lastError,
            row.lastErrorName,
            row.createdAt,
            row.generationId
          );

          outboxIds.push(row.id);
        }
      }

      if (
        tables.has('durability_outbox_seq') &&
        opts.slice.outboxNextVersion !== null
      ) {
        sql.exec(
          `INSERT INTO durability_outbox_seq (id, next_version) VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET next_version = MAX(next_version, excluded.next_version)`,
          opts.slice.outboxNextVersion
        );
      }

      if (
        tables.has('durability_socket_events') &&
        opts.slice.socketEvents.length > 0
      ) {
        const hasChannel = tableHasColumn(
          sql,
          'durability_socket_events',
          'channel'
        );

        for (const ev of opts.slice.socketEvents) {
          if (hasChannel) {
            sql.exec(
              `INSERT OR IGNORE INTO durability_socket_events
                 (channel, seq, name, payload, created_at)
               VALUES (?, ?, ?, ?, ?)`,
              ev.channel,
              ev.seq,
              ev.name,
              ev.payloadText,
              ev.createdAt
            );
          } else {
            sql.exec(
              `INSERT OR IGNORE INTO durability_socket_events
                 (seq, name, payload, created_at)
               VALUES (?, ?, ?, ?)`,
              ev.seq,
              ev.name,
              ev.payloadText,
              ev.createdAt
            );
          }
        }
      }

      const ctx: ShardPartitionContext<TSplitPoint> = {
        side: 'right',
        phase: 'settle',
        splitId: opts.splitId,
        splitPoint: opts.splitPoint,
        sql,
      };

      this.#applyReconciledAlarms(ctx);

      sql.exec(
        `UPDATE durability_shard_meta
         SET owner_do_id = ?, status = 'active', split_id = NULL, settled_split_id = ?
         WHERE id = 1`,
        this.#selfId,
        opts.splitId
      );

      return {
        settled: true,
        alreadySettled: false,
        claimedByRight: { callKeys, outboxIds },
        nextAlarmAt: earliestPendingAttemptAt(sql),
      };
    });
  }

  /**
   * Phase 3 on L: atomically prunes user data, deletes every call/memo/outbox
   * row claimed by R (`claimedByRight`) plus any row classified as `'right'`
   * or `'drop'`, re-derives L's alarms from surviving user data, clears
   * splitting state, and reconciles L's scheduler alarm.
   */
  async commitLeft(opts: {
    readonly splitId: string;
    readonly splitPoint: TSplitPoint;
    readonly claimedByRight?: ClaimedByRight;
  }): Promise<CommitLeftResult> {
    if (this.isUnsettledClone()) {
      return { committed: false, nextAlarmAt: null };
    }

    return this.#engine.transaction((sql): CommitLeftResult => {
      const ctx: ShardPartitionContext<TSplitPoint> = {
        side: 'left',
        phase: 'settle',
        splitId: opts.splitId,
        splitPoint: opts.splitPoint,
        sql,
      };

      // Prune L's user tables first so closures read only L's surviving rows.
      this.#pruneUserData?.(ctx);

      this.#partitionLocalTables(
        ctx,
        opts.claimedByRight ?? emptyClaimedByRight
      );

      this.#applyReconciledAlarms(ctx);

      sql.exec(
        `UPDATE durability_shard_meta
         SET status = 'active', split_id = NULL
         WHERE id = 1`
      );

      return {
        committed: true,
        nextAlarmAt: earliestPendingAttemptAt(sql),
      };
    });
  }

  #collectOwnedClaimKeys(sql: SqlStorage): ClaimedByRight {
    const tables = existingTables(sql);
    const callKeys: ClaimedCallKey[] = [];
    const outboxIds: string[] = [];

    if (tables.has('durability_calls')) {
      const hasChannel = tableHasColumn(sql, 'durability_calls', 'channel');

      const rows = v.parse(
        v.array(callKeyRowSchema),
        sql
          .exec(
            hasChannel
              ? 'SELECT channel, id FROM durability_calls'
              : 'SELECT id FROM durability_calls'
          )
          .toArray()
      );

      for (const row of rows) {
        callKeys.push({ channel: row.channel, id: row.id });
      }
    }

    if (tables.has('durability_outbox')) {
      const rows = v.parse(
        v.array(outboxIdRowSchema),
        sql.exec('SELECT id FROM durability_outbox').toArray()
      );

      for (const row of rows) {
        outboxIds.push(row.id);
      }
    }

    return { callKeys, outboxIds };
  }

  #partitionLocalTables(
    ctx: ShardPartitionContext<TSplitPoint>,
    claimedByRight: ClaimedByRight | null
  ): ClaimedByRight {
    const { sql } = ctx;
    const tables = existingTables(sql);
    const hasMemos = tables.has('durability_memos');

    const claimedCallSet = new Set<string>(
      claimedByRight === null
        ? []
        : claimedByRight.callKeys.map((entry) =>
            callKeyToken(entry.channel, entry.id)
          )
    );

    const claimedOutboxSet = new Set<string>(
      claimedByRight === null ? [] : claimedByRight.outboxIds
    );

    const keptCallKeys: ClaimedCallKey[] = [];
    const keptOutboxIds: string[] = [];

    if (tables.has('durability_calls')) {
      const hasChannel = tableHasColumn(sql, 'durability_calls', 'channel');

      const rows = v.parse(
        v.array(callRowSchema),
        sql.exec('SELECT * FROM durability_calls').toArray()
      );

      for (const row of rows) {
        const token = callKeyToken(row.channel, row.id);
        let keep: boolean;

        if (ctx.side === 'left' && claimedCallSet.has(token)) {
          // Deterministic handoff: R already owns this call.
          keep = false;
        } else {
          const view: PartitionableCall = {
            channel: row.channel,
            id: row.id,
            operation: row.operation,
            payload: decodePayload(row.payload),
            status: row.status,
            attempt: row.attempt,
            nextAttemptAt: row.next_attempt_at,
            generationId: row.generation_id,
            createdAt: row.created_at,
          };

          const decision =
            this.#partition.calls?.(view, ctx) ??
            (ctx.side === 'left' ? 'left' : 'drop');

          keep = decision === ctx.side;
        }

        if (keep) {
          keptCallKeys.push({ channel: row.channel, id: row.id });
        } else {
          if (hasChannel) {
            sql.exec(
              'DELETE FROM durability_calls WHERE channel = ? AND id = ?',
              row.channel,
              row.id
            );
          } else {
            sql.exec('DELETE FROM durability_calls WHERE id = ?', row.id);
          }

          if (hasMemos) {
            sql.exec(
              'DELETE FROM durability_memos WHERE owner = ? AND key = ?',
              tableOwner({
                name: 'durability_calls',
                key: 'id',
                channel: row.channel,
              }),
              row.id
            );
          }
        }
      }
    }

    if (tables.has('durability_alarms')) {
      const hasChannel = tableHasColumn(sql, 'durability_alarms', 'channel');

      const rows = v.parse(
        v.array(alarmRowSchema),
        sql.exec('SELECT * FROM durability_alarms').toArray()
      );

      const nowMs = Date.now();

      for (const row of rows) {
        const view: PartitionableAlarm = {
          channel: row.channel,
          name: row.name,
          status: row.status,
          scheduledAt: row.scheduled_at,
          nextAttemptAt: row.next_attempt_at,
          attempt: row.attempt,
          generationId: row.generation_id,
          createdAt: row.created_at,
        };

        const decision: ShardAlarmDecision =
          this.#partition.alarms?.(view, ctx) ??
          (ctx.side === 'left' ? { action: 'keep' } : { action: 'drop' });

        if (decision.action === 'drop') {
          deleteNamedAlarm(sql, hasChannel, hasMemos, row.channel, row.name);
        } else if (decision.action === 'reschedule') {
          const at = Math.max(0, Math.floor(decision.at));

          upsertNamedAlarm(sql, hasChannel, row.channel, row.name, at, nowMs);
        }
      }
    }

    if (tables.has('durability_outbox')) {
      const rows = v.parse(
        v.array(outboxRowSchema),
        sql.exec('SELECT * FROM durability_outbox').toArray()
      );

      for (const row of rows) {
        let keep: boolean;

        if (ctx.side === 'left' && claimedOutboxSet.has(row.id)) {
          keep = false;
        } else {
          const view: PartitionableOutboxEntry = {
            id: row.id,
            channel: row.channel,
            entryKey: row.entry_key,
            version: row.version,
            payload: decodePayload(row.payload),
            status: 'pending',
            attempt: row.attempt,
            nextAttemptAt: row.next_attempt_at,
            generationId: row.generation_id,
            createdAt: row.created_at,
          };

          const decision =
            this.#partition.outbox?.(view, ctx) ??
            (ctx.side === 'left' ? 'left' : 'drop');

          keep = decision === ctx.side;
        }

        if (keep) {
          keptOutboxIds.push(row.id);
        } else {
          sql.exec('DELETE FROM durability_outbox WHERE id = ?', row.id);

          if (hasMemos) {
            sql.exec(
              'DELETE FROM durability_memos WHERE owner = ? AND key = ?',
              tableOwner({
                name: 'durability_outbox',
                key: 'id',
                channel: row.channel,
              }),
              row.id
            );
          }
        }
      }
    }

    if (tables.has('durability_socket_events')) {
      const hasChannel = tableHasColumn(
        sql,
        'durability_socket_events',
        'channel'
      );

      const rows = v.parse(
        v.array(socketEventRowSchema),
        sql.exec('SELECT * FROM durability_socket_events').toArray()
      );

      for (const row of rows) {
        const view: PartitionableSocketEvent = {
          channel: row.channel,
          seq: row.seq,
          name: row.name,
          payload: decodePayload(row.payload),
          createdAt: row.created_at,
        };

        const decision =
          this.#partition.socketEvents?.(view, ctx) ??
          (ctx.side === 'left' ? 'left' : 'drop');

        if (decision !== ctx.side) {
          if (hasChannel) {
            sql.exec(
              'DELETE FROM durability_socket_events WHERE channel = ? AND seq = ?',
              row.channel,
              row.seq
            );
          } else {
            sql.exec(
              'DELETE FROM durability_socket_events WHERE seq = ?',
              row.seq
            );
          }
        }
      }
    }

    return { callKeys: keptCallKeys, outboxIds: keptOutboxIds };
  }

  #applyReconciledAlarms(ctx: ShardPartitionContext<TSplitPoint>): void {
    if (this.#reconcileAlarms === undefined) {
      return;
    }

    const { sql } = ctx;
    const tables = existingTables(sql);

    if (!tables.has('durability_alarms')) {
      return;
    }

    const hasChannel = tableHasColumn(sql, 'durability_alarms', 'channel');
    const hasMemos = tables.has('durability_memos');
    const reconciled = this.#reconcileAlarms(ctx);
    const nowMs = Date.now();

    for (const entry of reconciled) {
      const channel = entry.channel ?? defaultChannel;

      if (entry.at === null) {
        deleteNamedAlarm(sql, hasChannel, hasMemos, channel, entry.name);
      } else {
        const at = Math.max(0, Math.floor(entry.at));

        upsertNamedAlarm(sql, hasChannel, channel, entry.name, at, nowMs);
      }
    }
  }
}

traceMethods(DurabilityShard.prototype, 'DurabilityShard');
