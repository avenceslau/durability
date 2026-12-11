import { DurableObject } from 'cloudflare:workers';
import * as v from 'valibot';
import { Durability, DurabilityAlarms, DurabilityScheduler } from '../../src';
import {
  DurabilityShard,
  type ClaimedByRight,
  type RightShardSlice,
} from '../../src/experimental';

const itemPayloadSchema = v.object({ itemId: v.string() });

const nextDeadlineRowSchema = v.object({
  next_at: v.nullable(v.number()),
});

const exportedItemRowSchema = v.object({
  id: v.string(),
  expires_at: v.nullable(v.number()),
});

export type ExportedShardItem = v.InferOutput<typeof exportedItemRowSchema>;

export type ExportedSplitBatch = {
  readonly items: readonly ExportedShardItem[];
  readonly slice: RightShardSlice;
};

export class SplitShardObject extends DurableObject {
  private readonly scheduler = new DurabilityScheduler({ context: this.ctx });

  private readonly jobs = new Durability({
    scheduler: this.scheduler,
    handlers: {
      processItem: async ({ payload }: { payload: { itemId: string } }) => {
        this.ctx.storage.sql.exec(
          'INSERT INTO processed (item_id) VALUES (?)',
          payload.itemId
        );

        return payload.itemId;
      },
    },
  });

  private readonly alarms = new DurabilityAlarms({
    scheduler: this.scheduler,
    handlers: {
      reapTtl: async () => {
        this.ctx.storage.sql.exec(
          'INSERT INTO reaped (at_ms) VALUES (?)',
          Date.now()
        );
      },
    },
  });

  private readonly shard = new DurabilityShard<string>({
    scheduler: this.scheduler,
    pruneUserData: ({ side, splitPoint, sql }) => {
      if (side === 'left') {
        sql.exec('DELETE FROM items WHERE id >= ?', splitPoint);
      } else {
        sql.exec('DELETE FROM items WHERE id < ?', splitPoint);
      }
    },
    partition: {
      calls: (call, { splitPoint }) => {
        const parsed = v.safeParse(itemPayloadSchema, call.payload);

        if (parsed.success) {
          return parsed.output.itemId >= splitPoint ? 'right' : 'left';
        }

        return 'left';
      },
      alarms: (_alarm, { side }) =>
        side === 'left' ? { action: 'keep' } : { action: 'drop' },
    },
    reconcileAlarms: ({ sql }) => {
      const row = v.parse(
        nextDeadlineRowSchema,
        sql
          .exec(
            'SELECT MIN(expires_at) AS next_at FROM items WHERE expires_at IS NOT NULL'
          )
          .one()
      );

      return [{ name: 'reapTtl', at: row.next_at }];
    },
  });

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, expires_at INTEGER);
      CREATE TABLE IF NOT EXISTS processed (item_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reaped (at_ms INTEGER NOT NULL);
    `);
  }

  async putItem(id: string, expiresAt: number | null): Promise<void> {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO items (id, expires_at) VALUES (?, ?)',
      id,
      expiresAt
    );

    if (expiresAt !== null) {
      await this.alarms.reapTtl(expiresAt);
    }
  }

  async enqueueItemJob(callId: string, itemId: string): Promise<void> {
    await this.jobs.processItem({ id: callId, payload: { itemId } });
  }

  beginAndExport(splitId: string, splitPoint: string): ExportedSplitBatch {
    this.shard.beginSplit(splitId);

    const items = v.parse(
      v.array(exportedItemRowSchema),
      this.ctx.storage.sql
        .exec(
          'SELECT id, expires_at FROM items WHERE id >= ? ORDER BY id',
          splitPoint
        )
        .toArray()
    );

    const slice = this.shard.exportRightSlice({ splitId, splitPoint });

    return { items, slice };
  }

  async importSplit(
    splitId: string,
    splitPoint: string,
    items: readonly ExportedShardItem[],
    slice: RightShardSlice
  ): Promise<ClaimedByRight> {
    for (const item of items) {
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO items (id, expires_at) VALUES (?, ?)',
        item.id,
        item.expires_at
      );
    }

    const result = await this.shard.importRightSlice({
      splitId,
      splitPoint,
      slice,
    });

    return result.claimedByRight;
  }

  async commitSplit(
    splitId: string,
    splitPoint: string,
    claimedByRight: ClaimedByRight
  ): Promise<void> {
    await this.shard.commitLeft({ splitId, splitPoint, claimedByRight });
  }

  inspect() {
    return {
      items: this.ctx.storage.sql
        .exec('SELECT id, expires_at FROM items ORDER BY id')
        .toArray(),
      calls: this.ctx.storage.sql
        .exec('SELECT id FROM durability_calls ORDER BY id')
        .toArray(),
      alarms: this.ctx.storage.sql
        .exec('SELECT name, scheduled_at FROM durability_alarms ORDER BY name')
        .toArray(),
    };
  }

  alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  override alarm(info?: AlarmInvocationInfo) {
    return this.scheduler.alarm(info);
  }
}
