import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurabilityScheduler } from '../src/index.ts';
import { FakeStorage } from '../src/test-fakes.ts';
import {
  compareWithModel,
  randomFrom,
  type RecordedStep,
} from './conformance.ts';

const model = './scheduler/rollback.tla.ts';

const unitMs = 5_000;
const minimumDelay = 2;
const maxCommits = 3;
const deadlines = [0, 1, 2, 3] as const;
const recordingCount = 40;
const timeout = 30_000;

const Deadline = DurabilityScheduler.define({
  name: 'deadline',
  defaults: {},
  migrations: [
    {
      name: '001_create',
      up: 'CREATE TABLE deadline (due INTEGER NOT NULL)',
      down: 'DROP TABLE deadline',
    },
  ],
  mutations: {
    replace({ sql }, due: number | null) {
      sql.exec('DELETE FROM deadline');

      if (due !== null) {
        sql.exec('INSERT INTO deadline VALUES (?)', due);
      }
    },
  },
  schedule: {
    next: ({ sql }) => earliestIn(sql),
    run: () => {},
  },
});

function earliestIn(sql: SqlStorage) {
  return sql
    .exec<{ due: number | null }>('SELECT MIN(due) AS due FROM deadline')
    .one().due;
}

class CallerFailedError extends Error {}

async function microtasks() {
  for (let turn = 0; turn < 300; turn += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

type Stage = 'idle' | 'reading' | 'repairing';

class RecordedScheduler {
  readonly steps: RecordedStep[] = [];
  readonly #storage = new FakeStorage();
  readonly #startedAt = Date.now();
  readonly #deadline: InstanceType<typeof Deadline>;
  #commits = 0;
  #requested = false;
  #observed = 0;
  #stage: Stage = 'idle';
  #resume: () => void = () => {};
  #finishing: 'compare' | 'refresh' | null = null;
  #isStarting = true;

  constructor() {
    const scheduler = new DurabilityScheduler({
      context: { storage: this.#pausedStorage(), waitUntil: () => {} },
      alarmMinDelayMs: minimumDelay * unitMs,
    });

    this.#deadline = new Deadline({ scheduler });
  }

  static async start() {
    const recorded = new RecordedScheduler();
    await microtasks();
    recorded.#isStarting = false;
    recorded.steps.push({ state: recorded.observe() });

    return recorded;
  }

  get isChecking() {
    return this.#requested || this.#stage !== 'idle';
  }

  get #canAdvance() {
    return this.isChecking && this.#stage !== 'repairing';
  }

  get canCommit() {
    return this.#commits < maxCommits;
  }

  observe() {
    return {
      pending: this.#units(earliestIn(this.#storage.sql)),
      physical: this.#units(this.#storage.alarmAt),
      timer: vi.getTimerCount(),
      commits: this.#commits,
      requested: this.#requested,
      stage: this.#stage,
      observed: this.#observed,
    };
  }

  commit(due: number) {
    this.#replace(due);
    this.#recordCommit(due, false);
  }

  commitAndRollBack(due: number) {
    try {
      this.#storage.transactionSync(() => {
        this.#replace(due);
        throw new CallerFailedError();
      });
    } catch (error) {
      if (!(error instanceof CallerFailedError)) {
        throw error;
      }
    }

    this.#recordCommit(due, true);
  }

  async commitAndRollBackLate(due: number, checkSteps: number) {
    const rolledBack = this.#storage.transaction(async () => {
      this.commit(due);
      await this.advance();

      for (let step = 1; step < checkSteps && this.#canAdvance; step += 1) {
        // eslint-disable-next-line no-await-in-loop
        await this.advance();
      }

      throw new CallerFailedError();
    });

    const [outcome] = await Promise.allSettled([rolledBack]);

    if (
      outcome.status === 'fulfilled' ||
      !(outcome.reason instanceof CallerFailedError)
    ) {
      throw new Error('Expected the caller to roll back');
    }

    await microtasks();
    this.steps.push({ state: this.observe() });
  }

  async advance() {
    if (this.#stage !== 'idle') {
      this.#finishing = this.#stage === 'reading' ? 'compare' : 'refresh';
      this.#stage = 'idle';
      this.#resume();
    }

    await microtasks();
    this.#recordFinished();
  }

  async finishChecks() {
    while (this.isChecking) {
      // eslint-disable-next-line no-await-in-loop
      await this.advance();
    }
  }

  #replace(due: number) {
    this.#deadline.replace(due === 0 ? null : this.#startedAt + due * unitMs);
  }

  #recordCommit(due: number, isRolledBack: boolean) {
    this.#commits += 1;
    this.#requested = true;
    this.steps.push({
      action: `commit(${due},${isRolledBack ? 'TRUE' : 'FALSE'})`,
      state: this.observe(),
    });
  }

  #recordFinished() {
    if (this.#finishing === null) {
      return;
    }

    const action = this.#finishing;
    this.#finishing = null;
    this.steps.push({ action, state: this.observe() });
  }

  #units(timestamp: number | null) {
    return timestamp === null ? 0 : (timestamp - this.#startedAt) / unitMs;
  }

  #pause(stage: Stage) {
    this.#stage = stage;

    return new Promise<void>((resolve) => {
      this.#resume = resolve;
    });
  }

  #pausedStorage() {
    const storage = this.#storage;

    const getAlarm = async () => {
      const alarm = storage.alarmAt;

      if (!this.#isStarting) {
        this.#recordFinished();
        this.#requested = false;
        this.#observed = this.#units(alarm);
        const resumed = this.#pause('reading');
        this.steps.push({ action: 'readAlarm', state: this.observe() });
        await resumed;
      }

      return alarm;
    };

    const transaction: FakeStorage['transaction'] = async (closure) => {
      if (!this.#isStarting) {
        const resumed = this.#pause('repairing');
        this.#recordFinished();
        await resumed;
      }

      return storage.transaction(closure);
    };

    const paused = new Map<PropertyKey, unknown>([
      ['getAlarm', getAlarm],
      ['transaction', transaction],
    ]);

    return new Proxy(storage, {
      get: (target, name: keyof FakeStorage) =>
        paused.get(name) ?? target[name],
    });
  }
}

async function record(seed: number, canRollBackLate: boolean) {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const random = randomFrom(seed);
  const scheduler = await RecordedScheduler.start();

  while (scheduler.canCommit || scheduler.isChecking) {
    if (!scheduler.canCommit || (scheduler.isChecking && random() < 0.6)) {
      // eslint-disable-next-line no-await-in-loop
      await scheduler.advance();
      continue;
    }

    const due = deadlines[Math.floor(random() * deadlines.length)] ?? 0;
    const choice = random();

    if (canRollBackLate && !scheduler.isChecking && choice < 0.5) {
      // eslint-disable-next-line no-await-in-loop
      await scheduler.commitAndRollBackLate(due, random() < 0.5 ? 1 : 3);
    } else if (choice < 0.75) {
      scheduler.commit(due);
    } else {
      scheduler.commitAndRollBack(due);
    }
  }

  vi.useRealTimers();

  return scheduler.steps;
}

async function recordAll(canRollBackLate: boolean) {
  const recordings: RecordedStep[][] = [];

  for (let seed = 1; seed <= recordingCount; seed += 1) {
    // eslint-disable-next-line no-await-in-loop
    recordings.push(await record(seed * 7_919, canRollBackLate));
  }

  return recordings;
}

afterEach(() => {
  vi.useRealTimers();
});

describe(
  'scheduler rollback model against the real scheduler',
  { timeout },
  () => {
    it.each([
      { callers: 'only roll back synchronously', canRollBackLate: false },
      { callers: 'also roll back later', canRollBackLate: true },
    ])('matches when callers $callers', async ({ canRollBackLate }) => {
      expect(
        await compareWithModel(model, await recordAll(canRollBackLate))
      ).toEqual({ accepted: recordingCount, mismatched: 0, brokenRules: [] });
    });

    it.each([
      {
        mistake: 'a late rollback loses the work',
        replace: '  pending = undoPending;',
        with: '  pending = 0;',
      },
      {
        mistake: 'cancelled work stops the timer',
        replace: '  if (due === 1) {\n    timer = 1;\n  }',
        with: '  timer = due < 2 ? due : 0;',
      },
      {
        mistake: 'a rollback restores the cached alarm',
        replace: '    physical = before;',
        with: '    physical = before;\n    cached = before;',
      },
      {
        mistake: 'an alarm later than the work counts as fine',
        replace: 'alarm < due || alarm > Math.max(due, 2)',
        with: 'alarm < due',
      },
    ])('notices when the model says $mistake', async (planted) => {
      const { mismatched } = await compareWithModel(
        model,
        await recordAll(true),
        planted
      );

      expect(mismatched).toBeGreaterThan(0);
    });

    it('keeps the timer when a caller rolls back after the check', async () => {
      vi.useFakeTimers();
      const scheduler = await RecordedScheduler.start();
      scheduler.commit(1);
      await scheduler.finishChecks();
      expect(scheduler.observe()).toMatchObject({ pending: 1, timer: 1 });

      await scheduler.commitAndRollBackLate(0, 3);

      expect(scheduler.observe()).toMatchObject({ pending: 1, timer: 1 });
    });
  }
);
