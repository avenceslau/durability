import { traceLifecycle, traceMethods } from '../shared/dev.ts';
import { reportFailure } from '../shared/errors.ts';
import type { DurabilityLifecycleEvent, Emit } from '../shared/lifecycle.ts';
import { durabilityOutboxMigrations } from './migrations.ts';
import {
  migrateCapability,
  type DurabilityMigrationResult,
} from '../shared/migrations.ts';
import { engineFor, type Engine } from '../scheduler/index.ts';
import {
  parseConfig,
  type DurabilityOutboxConfig,
  type ReplaceSettings,
  type QueueSettings,
} from './config.ts';
import { entityOf, type Staging } from './entries.ts';
import { ReplaceMode } from './replace.ts';
import { QueueMode } from './queue/index.ts';

export type { DurabilityOutboxConfig } from './config.ts';

export type { OutboxEntry, QueuedOutboxEntry } from './entries.ts';

/** A lifecycle event for one of this outbox's entries. */
export type DurabilityOutboxEvent = Extract<
  DurabilityLifecycleEvent,
  { entityKind: 'outbox_entry' }
>;

/**
 * Package-internal: stages inside a transaction another helper already holds,
 * so its reports commit atomically with that helper's own rows. Assigned by
 * the class's static block.
 */
export let stageWithin: <Value>(
  outbox: DurabilityOutbox<Value>,
  sql: SqlStorage,
  key: string,
  value: Value
) => number;

/** Package-internal: `ReplaceMode.discard` of an outbox in replace mode. */
export let discardWithin: (
  outbox: DurabilityOutbox<never>,
  sql: SqlStorage,
  key: string
) => void;

/** Package-internal: `ReplaceMode.publishNow` of an outbox in replace mode. */
export let publishNow: (
  outbox: DurabilityOutbox<never>,
  key: string
) => Promise<boolean>;

const replaceModeOf = <Value>(
  mode: ReplaceMode<Value> | QueueMode<Value, unknown>
): ReplaceMode<Value> => {
  if (!(mode instanceof ReplaceMode)) {
    throw new TypeError('Only replace mode drops or publishes one key');
  }

  return mode;
};

/**
 * A composable DO capability: durable delivery of what the application
 * stages in the same transaction as the state it describes. A channel
 * delivers in one of two modes. In `replace` mode a key holds its newest
 * value, which is published in batches until acknowledged; a newer stage
 * replaces an older one. In `queue` mode every entry is delivered, one at a
 * time, in the order the channel's entries were staged, and its reply comes
 * back in the commit that settles it.
 */
export class DurabilityOutbox<Value = unknown, Reply = unknown> {
  readonly #engine: Engine;
  readonly #settings: ReplaceSettings<Value> | QueueSettings<Value, Reply>;
  readonly #mode: ReplaceMode<Value> | QueueMode<Value, Reply>;
  readonly #emit: Emit;

  constructor(config: DurabilityOutboxConfig<Value, Reply>) {
    const settings = parseConfig(config);
    this.#settings = settings;
    this.#engine = engineFor(config);
    this.#emit = traceLifecycle(
      this.#engine.emitter(config.onLifecycleEvent ?? null)
    );
    this.#engine.migrateSchema('outbox', durabilityOutboxMigrations);
    // The modes keep their entries in a table each, and a channel has one mode.
    this.#engine.claimChannel('outbox', settings.channel, 'An outbox');

    this.#mode =
      settings.mode === 'queue'
        ? new QueueMode(this.#engine, settings, this.#emit)
        : new ReplaceMode(this.#engine, settings, this.#emit);
  }

  static migrate(
    context: Pick<DurableObjectState, 'storage'>,
    target?: string | null
  ): DurabilityMigrationResult {
    return migrateCapability(
      context.storage,
      'outbox',
      durabilityOutboxMigrations,
      target
    );
  }

  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return this.#engine.alarm(info);
  }

  /**
   * Durably stages `value` under `key`. On a SQLite-backed object, staging
   * inside `ctx.storage.transaction()` commits atomically with the
   * application's own writes in that transaction.
   *
   * In replace mode the value replaces the key's pending one, and the
   * returned number is its version. In queue mode the entry is
   * appended to the channel, and the returned number is its position; while
   * the channel still holds an entry under `key`, that entry stands and the
   * call writes nothing.
   */
  async stage(key: string, value: Value): Promise<number> {
    const staged = await this.#engine.transaction((sql) =>
      this.#stage(sql, key, value)
    );

    this.#emitRegistered(staged);

    return staged.generation;
  }

  /**
   * Stages `value` under `key` in a synchronous commit, with the meaning and
   * the result of `stage`. Inside `ctx.storage.transactionSync()`, or inside
   * another helper's synchronous commit such as a `DurabilityMachine` action,
   * the stage joins the caller's transaction: it commits with the caller's
   * writes, or is rolled back with them and leaves no trace.
   */
  stageSync(key: string, value: Value): number {
    const staged = this.#engine.commit((sql) => this.#stage(sql, key, value));

    // By the next microtask the caller's synchronous transaction has ended;
    // the entry is still stored only if it committed.
    queueMicrotask(() => {
      try {
        if (this.#mode.isStored(this.#engine.sql, staged)) {
          this.#emitRegistered(staged);
        }
      } catch (error) {
        reportFailure(
          'durability.outbox.stage_check_failed',
          { channel: this.#settings.channel },
          error
        );
      }
    });

    return staged.generation;
  }

  /**
   * Removes the current entry for `key` in replace mode, if present. Joins
   * the caller's synchronous transaction just like `stageSync`. A publish
   * already in flight can finish, but its acknowledgement or retry has no
   * effect, even if the key is staged again. Throws in queue mode.
   */
  discardSync(key: string): void {
    const mode = replaceModeOf(this.#mode);
    this.#engine.commit((sql) => mode.discard(sql, key));
  }

  #stage(sql: SqlStorage, key: string, value: Value): Staging {
    this.#engine.assertAcceptingWork();

    return this.#mode.stage(sql, key, value);
  }

  #emitRegistered(staged: Staging): void {
    if (!staged.isNew) {
      return;
    }

    this.#emit({
      ...entityOf(this.#settings.mode, this.#settings.channel, staged),
      type: 'registered',
      timestamp: staged.stagedAt,
      attempt: 0,
    });
  }

  static {
    stageWithin = (outbox, sql, key, value) => {
      const staged = outbox.#stage(sql, key, value);
      outbox.#emitRegistered(staged);

      return staged.generation;
    };

    discardWithin = (outbox, sql, key) =>
      replaceModeOf(outbox.#mode).discard(sql, key);

    publishNow = (outbox, key) => replaceModeOf(outbox.#mode).publishNow(key);
  }
}

traceMethods(DurabilityOutbox.prototype, 'DurabilityOutbox');
