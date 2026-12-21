import type { Engine } from '../../scheduler/index.js';
import { reportFailure, serializeError } from '../../shared/errors.js';
import { deserialize } from '../../shared/serialization.js';
import type { QueueAttempts } from './attempts.js';
import type { QueueItemRow, QueueStore } from './store.js';
import type {
  AdmittedItem,
  DurabilitySemaphoreQueueConfig,
  DurabilitySemaphoreQueueEvent,
} from './types.js';

type AdmissionOptions<Body> = {
  admit: DurabilitySemaphoreQueueConfig<Body>['admit'];
  finished: NonNullable<
    DurabilitySemaphoreQueueConfig<Body>['finished']
  > | null;
  finishedCheckMs: number;
  maxAdmitBatch: number;
};

export class QueueAdmission<Body> {
  #notifying: Promise<void> | undefined;
  #checking: Promise<void> | undefined;

  constructor(
    private readonly engine: Pick<
      Engine,
      'transaction' | 'scheduleNextAlarm' | 'acquirePermit'
    >,
    private readonly store: QueueStore,
    private readonly attempts: QueueAttempts,
    private readonly options: AdmissionOptions<Body>,
    private readonly emit: (event: DurabilitySemaphoreQueueEvent) => void
  ) {}

  nextTimerAt(): number | undefined {
    return this.store.nextPendingAt({
      unnotified: this.#notifying === undefined,
      notified: this.options.finished !== null && this.#checking === undefined,
    });
  }

  /** Releases admitted items `finished` reports done, one check at a time. */
  async releaseFinished(
    now: number,
    release: (id: string) => Promise<boolean>
  ): Promise<void> {
    if (this.#checking) {
      return this.#checking;
    }

    const finished = this.options.finished;

    if (finished === null || this.store.listCheckDue(now, 1).length === 0) {
      return;
    }

    this.#checking = this.#checkFinished(now, finished, release).finally(() => {
      this.#checking = undefined;

      return this.engine.scheduleNextAlarm();
    });

    return this.#checking;
  }

  async #checkFinished(
    now: number,
    finished: NonNullable<DurabilitySemaphoreQueueConfig<Body>['finished']>,
    release: (id: string) => Promise<boolean>
  ): Promise<void> {
    // Schedule the next check before asking, as admit() claims its batch: rows
    // left due while finished() runs would re-arm the alarm at once.
    const later = now + this.options.finishedCheckMs;

    const due = await this.engine.transaction(() => {
      const rows = this.store.listCheckDue(now, this.options.maxAdmitBatch);

      for (const row of rows) {
        this.store.updateItem({ ...row, next_attempt_at: later });
      }

      return rows;
    });

    if (due.length === 0) {
      return;
    }

    let done: string[] = [];

    try {
      done = await this.attempts.deadline('finished', () =>
        finished(due.map((row) => row.id))
      );
    } catch (error) {
      reportFailure(
        'durability.semaphore_queue.finished_failed',
        { count: due.length },
        error
      );
    }

    const asked = new Set(due.map((row) => row.id));

    for (const id of new Set(done)) {
      if (!asked.has(id)) {
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      await release(id);
    }
  }

  /** Hands admitted, unnotified items to `admit()`, one batch at a time. */
  async notify(): Promise<void> {
    if (this.#notifying) {
      return this.#notifying;
    }

    const due = this.store.listUnnotified(
      Date.now(),
      this.options.maxAdmitBatch
    );

    if (due.length === 0) {
      return;
    }

    this.#notifying = this.#notifyBatch(due).finally(() => {
      this.#notifying = undefined;

      return this.engine.scheduleNextAlarm();
    });

    return this.#notifying;
  }

  async #notifyBatch(due: QueueItemRow[]): Promise<void> {
    const release = await this.engine.acquirePermit();

    try {
      const deadline = Date.now() + this.attempts.timeoutMs;

      // Claim the batch so a concurrent alarm cannot notify the same items.
      const claimed = await this.engine.transaction(() => {
        const rows: QueueItemRow[] = [];

        for (const item of due) {
          const current = this.store.getItem(item.id);

          if (!current || current.status !== 'admitted' || current.notified) {
            continue;
          }

          const row = {
            ...current,
            attempt: current.attempt + 1,
            next_attempt_at: deadline,
          };

          this.store.updateItem(row);
          rows.push(row);
        }

        return rows;
      });

      if (claimed.length === 0) {
        return;
      }

      const admitted = claimed.map(
        (row): AdmittedItem<Body> => ({
          id: row.id,
          key: row.key,
          group: row.grp,
          // SAFETY: enqueue is the only writer of item payloads, each
          // serialized from a Body.
          body: deserialize(row.payload) as Body,
          enqueuedAt: row.created_at,
          admittedAt: row.admitted_at ?? row.created_at,
          via: row.lease_id === null ? 'grant' : 'lease',
        })
      );

      let failure: unknown;

      try {
        await this.attempts.deadline('admit', () =>
          this.options.admit(admitted)
        );
      } catch (error) {
        failure = error;
      }

      await this.engine.transaction(() => {
        for (const row of claimed) {
          const current = this.store.getItem(row.id);

          if (!current || current.attempt !== row.attempt) {
            continue;
          }

          this.store.updateItem(
            failure === undefined
              ? {
                  ...current,
                  notified: 1,
                  next_attempt_at: Date.now() + this.options.finishedCheckMs,
                }
              : {
                  ...current,
                  next_attempt_at:
                    Date.now() + this.attempts.retryDelay(row.attempt),
                }
          );
        }
      });

      if (failure !== undefined) {
        reportFailure(
          'durability.semaphore_queue.admit_failed',
          { count: claimed.length, error: serializeError(failure).message },
          failure
        );

        return;
      }

      for (const item of admitted) {
        this.emit({
          entityKind: 'semaphore_item',
          type: 'admitted',
          timestamp: item.admittedAt,
          id: item.id,
          key: item.key,
          group: item.group,
          waitMs: Math.max(0, item.admittedAt - item.enqueuedAt),
        });
      }
    } finally {
      release();
    }
  }
}
