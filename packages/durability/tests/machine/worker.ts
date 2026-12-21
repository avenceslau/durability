import { DurableObject } from 'cloudflare:workers';
import { createAsyncLogic } from 'xstate';
import {
  reviewMachine,
  type Outcome,
  type ReviewInput,
  type Verdict,
} from '../../../../examples/document-review/machine';
import { DurabilityMachine } from '../../src/machine/index';
import { DurabilityOutbox } from '../../src/outbox/index';
import { isFunction } from '../../src/shared/predicates';
import { DurabilityScheduler } from '../../src/scheduler/index';

const rollbackMessage = 'caller rolled back';

type Cursor = { rowsWritten: number };

type ReviewMessage =
  | ({ kind: 'invite' } & ReviewInput)
  | ({ kind: 'archive' } & Outcome);

const countedTables = [
  'durability_machines',
  'durability_machine_timers',
  'durability_outbox_queue',
];

export class ReviewObject extends DurableObject {
  private readonly cursors: Cursor[] = [];
  private queryCount = 0;
  private alarmWriteCount = 0;
  private deadlineMs = 60 * 60_000;
  private inviteFailures = 0;
  private inviteGate: Promise<void> | null = null;
  private openInviteGate: (() => void) | null = null;
  private readonly inviteKeys: string[] = [];
  private collectRuns = 0;
  private finishCollect: ((verdict: Verdict) => void) | null = null;
  private archivedOutcome: string | null = null;
  private readonly alarmRetries: boolean[] = [];
  private activeAlarmCount = 0;

  private readonly scheduler = new DurabilityScheduler({
    context: {
      storage: this.countingStorage(),
      // Preserve the real scheduler context while counting storage calls. Recovery relies on alarms.
      // oxlint-disable-next-line durability/no-wait-until-in-durable-object
      waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
    },
    alarmMinDelayMs: 1_000,
  });

  private readonly outbox = new DurabilityOutbox<ReviewMessage>({
    scheduler: this.scheduler,
    mode: 'queue',
    retries: { delay: () => 50 },
    deliver: async ({ key, value: message }) => {
      if (message.kind === 'archive') {
        this.archivedOutcome = message.outcome;

        return;
      }

      this.inviteKeys.push(key);
      await this.inviteGate;

      if (this.inviteFailures > 0) {
        this.inviteFailures -= 1;
        throw new Error('reviewers unavailable');
      }
    },
    onDelivered: ({ value: message }) => {
      if (message.kind === 'invite') {
        this.review.send({
          type: 'INVITED',
          invited: message.reviewers.length,
        });
      }
    },
  });

  private readonly review = new DurabilityMachine({
    scheduler: this.scheduler,
    machine: reviewMachine.provide({
      delays: { deadline: () => this.deadlineMs },
      actions: {
        invite: (invitation) => {
          this.outbox.stageSync(this.review.idempotencyKey(), {
            kind: 'invite',
            ...invitation,
          });
        },
        archive: (outcome) => {
          this.outbox.stageSync(this.review.idempotencyKey(), {
            kind: 'archive',
            ...outcome,
          });
        },
      },
      actors: {
        collect: createAsyncLogic<Verdict, { documentId: string }>({
          run: () => {
            this.collectRuns += 1;

            return new Promise<Verdict>((resolve) => {
              this.finishCollect = resolve;
            });
          },
        }),
      },
    }),
    destroyOnDone: 'afterDeliveries',
  });

  private countingStorage(): DurableObjectStorage {
    const sql = new Proxy(this.ctx.storage.sql, {
      get: (target, key) => {
        if (key === 'exec') {
          return (query: string, ...bindings: SqlStorageValue[]) => {
            const cursor = target.exec(query, ...bindings);
            this.cursors.push(cursor);
            this.queryCount += 1;

            return cursor;
          };
        }

        const value: unknown = Reflect.get(target, key);

        return isFunction(value) ? value.bind(target) : value;
      },
    });

    return new Proxy(this.ctx.storage, {
      get: (storage, key) => {
        if (key === 'sql') {
          return sql;
        }

        if (key === 'setAlarm' || key === 'deleteAlarm') {
          return (...args: [number | Date]) => {
            this.alarmWriteCount += 1;

            return key === 'setAlarm'
              ? storage.setAlarm(...args)
              : storage.deleteAlarm();
          };
        }

        const value: unknown = Reflect.get(storage, key);

        return isFunction(value) ? value.bind(storage) : value;
      },
    });
  }

  open(
    input: ReviewInput,
    options: {
      deadlineMs?: number;
      inviteFailures?: number;
      shouldHoldInvite?: boolean;
    } = {}
  ) {
    this.deadlineMs = options.deadlineMs ?? this.deadlineMs;
    this.inviteFailures = options.inviteFailures ?? 0;

    if (options.shouldHoldInvite) {
      this.inviteGate = new Promise((resolve) => {
        this.openInviteGate = resolve;
      });
    }

    return this.review.start(input).value;
  }

  releaseInvite(): void {
    this.openInviteGate?.();
  }

  withdraw(): boolean {
    if (this.review.snapshot?.status !== 'active') {
      return false;
    }

    return this.review.send({ type: 'WITHDRAW' }).accepted;
  }

  withdrawAndCountRows() {
    return {
      accepted: this.withdraw(),
      storedRows: this.storedRows(),
    };
  }

  status() {
    return this.review.snapshot?.value;
  }

  verdict(verdict: Verdict): boolean {
    const finish = this.finishCollect;
    this.finishCollect = null;

    if (finish === null) {
      return false;
    }

    finish(verdict);

    return true;
  }

  async openAndRollBack(input: ReviewInput) {
    const alarmBefore = await this.ctx.storage.getAlarm();

    try {
      this.ctx.storage.transactionSync(() => {
        this.review.start(input);
        throw new Error(rollbackMessage);
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== rollbackMessage) {
        throw error;
      }
    }

    // Read before the helper's own checks, which run in a later microtask.
    const alarmAfter = this.ctx.storage.getAlarm();

    return {
      alarmBefore,
      alarmAfter: await alarmAfter,
      storedRows: this.storedRows(),
    };
  }

  takeWrites(): { rows: number; alarmWrites: number } {
    const rows = this.cursors.reduce(
      (total, cursor) => total + cursor.rowsWritten,
      0
    );

    const alarmWrites = this.alarmWriteCount;
    this.cursors.length = 0;
    this.alarmWriteCount = 0;

    return { rows, alarmWrites };
  }

  takeQueryCount(): number {
    const count = this.queryCount;
    this.queryCount = 0;

    return count;
  }

  seen() {
    return {
      inviteKeys: this.inviteKeys,
      collectRuns: this.collectRuns,
      archivedOutcome: this.archivedOutcome,
      alarmRetries: this.alarmRetries,
      activeAlarmCount: this.activeAlarmCount,
    };
  }

  storedRows(): Record<string, number> {
    const { sql } = this.ctx.storage;

    const existing = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
      )
      .toArray()
      .map(({ name }) => name)
      .filter((name) => countedTables.includes(name));

    return Object.fromEntries(
      existing.map((name) => [
        name,
        Number(
          sql.exec(`SELECT COUNT(*) AS count FROM ${name}`).one()['count']
        ),
      ])
    );
  }

  physicalAlarm(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async simulateCrash(): Promise<void> {
    await this.ctx.storage.sync();
    this.ctx.abort('reset');
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo) {
    this.alarmRetries.push(alarmInfo?.isRetry ?? false);
    this.activeAlarmCount++;

    try {
      await this.review.alarm(alarmInfo);
    } finally {
      this.activeAlarmCount--;
    }
  }
}
