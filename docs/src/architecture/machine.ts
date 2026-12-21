import physicalSource from '../../../packages/durability/src/scheduler/physical-alarm.ts?raw';
import engineSource from '../../../packages/durability/src/scheduler/engine.ts?raw';
import worker from '../../../examples/document-review/worker.ts?raw';
import definition from '../../../examples/document-review/machine.ts?raw';
import actors from '../../../packages/durability/src/machine/runtime/actors.ts?raw';
import commitSource from '../../../packages/durability/src/machine/runtime/commit.ts?raw';
import execution from '../../../packages/durability/src/machine/runtime/execution.ts?raw';
import machine from '../../../packages/durability/src/machine/index.ts?raw';
import instances from '../../../packages/durability/src/machine/persistence/instances.ts?raw';
import migrations from '../../../packages/durability/src/machine/persistence/migrations.ts?raw';
import snapshot from '../../../packages/durability/src/machine/persistence/snapshot.ts?raw';
import timers from '../../../packages/durability/src/machine/runtime/timers.ts?raw';
import transitions from '../../../packages/durability/src/machine/runtime/transitions.ts?raw';
import queue from '../../../packages/durability/src/outbox/queue/index.ts?raw';
import scheduler from '../../../packages/durability/src/scheduler/index.ts?raw';
import {
  sourceExcerpt,
  sourceFocus,
  validateWalkthrough,
  type ArchitectureWalkthrough,
} from '../lib/architecture.ts';

const physicalSourceFile =
  'packages/durability/src/scheduler/physical-alarm.ts';

const engineSourceFile = 'packages/durability/src/scheduler/engine.ts';
const workerFile = 'examples/document-review/worker.ts';
const definitionFile = 'examples/document-review/machine.ts';
const machineDirectory = 'packages/durability/src/machine';
const actorsFile = `${machineDirectory}/runtime/actors.ts`;
const commitFile = `${machineDirectory}/runtime/commit.ts`;
const executionFile = `${machineDirectory}/runtime/execution.ts`;
const machineFile = `${machineDirectory}/index.ts`;
const instancesFile = `${machineDirectory}/persistence/instances.ts`;
const migrationsFile = `${machineDirectory}/persistence/migrations.ts`;
const snapshotFile = `${machineDirectory}/persistence/snapshot.ts`;
const timersFile = `${machineDirectory}/runtime/timers.ts`;
const transitionsFile = `${machineDirectory}/runtime/transitions.ts`;
const queueFile = 'packages/durability/src/outbox/queue/index.ts';
const schedulerFile = 'packages/durability/src/scheduler/index.ts';

const reviewObject = sourceExcerpt(
  worker,
  workerFile,
  'review-object',
  'Review Durable Object',
  'export class Review extends DurableObject<Env> {',
  '    return this.review.alarm(alarmInfo);\n  }'
);

const deliver = sourceExcerpt(
  worker,
  workerFile,
  'deliver',
  'Deliver one message',
  '  private async deliver({',
  '      throw new Error(`Inviting failed with ${response.status}`);\n    }\n  }'
);

const waitForVerdict = sourceExcerpt(
  worker,
  workerFile,
  'wait-for-verdict',
  'Poll for a verdict',
  '  private async waitForVerdict(',
  '      await scheduler.wait(pollMs, { signal });\n    }\n  }'
);

const fetchHandler = sourceExcerpt(
  worker,
  workerFile,
  'fetch',
  'Route a request to the review’s object',
  'const app = new Hono<{ Bindings: Env }>();',
  'export default app;'
);

const reviewMachine = sourceExcerpt(
  definition,
  definitionFile,
  'review-machine',
  'The review machine',
  'export const reviewMachine = reviewSetup.createMachine({',
  '});'
);

const finalState = sourceExcerpt(
  definition,
  definitionFile,
  'final-state',
  'A final state that stages the outcome',
  "const archivingFinalState = (outcome: Outcome['outcome']) =>",
  '    },\n  });'
);

const engineForObject = sourceExcerpt(
  scheduler,
  schedulerFile,
  'engine-for-object',
  'One scheduler per object',
  'const engineForObject = (config: DurabilitySchedulerConfig): Engine => {',
  '  return engine;\n};'
);

const tables = sourceExcerpt(
  migrations,
  migrationsFile,
  'tables',
  'The machine’s three tables',
  '    // `live_work` repeats whether the snapshot holds a child actor that has',
  '        sequence INTEGER NOT NULL\n      ) WITHOUT ROWID;'
);

const register = sourceExcerpt(
  machine,
  machineFile,
  'register',
  'Create the tables and attach to the scheduler',
  "    engine.migrateSchema('machine', durabilityMachineMigrations);",
  '      stop: () => this.#stop(),\n    });\n  }'
);

const start = sourceExcerpt(
  transitions,
  transitionsFile,
  'start',
  'Enter the initial state once',
  '  start(instance: LoadedInstance, input: unknown): void {',
  '        crypto.randomUUID()\n      );\n    });\n  }'
);

const apply = sourceExcerpt(
  transitions,
  transitionsFile,
  'apply',
  'Apply one event',
  '  apply(input: Delivery): boolean {',
  '      return accepted;\n    });\n  }'
);

const commitStep = sourceExcerpt(
  commitSource,
  commitFile,
  'commit-step',
  'Write one step in one commit',
  '  commitStep(\n    instance: LoadedInstance,',
  '      ...afterCommit,\n    ]);\n  }'
);

const carryOutEffect = sourceExcerpt(
  commitSource,
  commitFile,
  'carry-out-effect',
  'Carry out XState’s effects inside the commit',
  '  #carryOutEffect(commit: OpenCommit, { effect, ...identity }: MachineEffect) {',
  '        effect.exec();\n      }\n    }\n  }'
);

const idempotencyKey = sourceExcerpt(
  commitSource,
  commitFile,
  'idempotency-key',
  'The key of the running action',
  '  idempotencyKey(): string {',
  '    return `${address}:${commit.startId}:${commit.runningActionEffectId}`;\n  }'
);

const writeSnapshot = sourceExcerpt(
  commitSource,
  commitFile,
  'write-snapshot',
  'Write the snapshot as the next revision',
  '  #writeSnapshotRow(',
  '    this.#instances.setLiveWork(instance, stored.hasLiveWork);\n  }'
);

const scheduleTimer = sourceExcerpt(
  commitSource,
  commitFile,
  'schedule-timer',
  'Write a timer row',
  '  scheduleTimer(source: string, timer: TimerKey, delayMs: number): void {',
  "      emitTask({ type: 'timer_scheduled', timer: name, dueAt })\n    );\n  }"
);

const cancelTimer = sourceExcerpt(
  commitSource,
  commitFile,
  'cancel-timer',
  'Delete a timer row',
  '  cancelTimer(source: string, timer: TimerKey): void {',
  "        emitTask({ type: 'timer_cancelled', timer: name })\n      );\n    }\n  }"
);

const createExecution = sourceExcerpt(
  execution,
  executionFile,
  'create-execution',
  'What the helper does for XState',
  'export const createExecution = (',
  '    host.inspect === null ? {} : { inspect: host.inspect }\n  );'
);

const checkCommits = sourceExcerpt(
  instances,
  instancesFile,
  'check-commits',
  'Run the work of commits that stand',
  '  #checkCommits(): void {',
  '    this.#hooks.afterCommitsChecked();\n  }'
);

const readInstance = sourceExcerpt(
  snapshot,
  snapshotFile,
  'read-instance',
  'Restore a stored snapshot',
  'export function restoreInstance(',
  '      cause\n    );\n  }\n}'
);

const storedChildren = sourceExcerpt(
  snapshot,
  snapshotFile,
  'stored-children',
  'Whether a snapshot holds live work',
  'const hasLiveWork = (',
  "    (child) => child.snapshot.status === 'active'\n  );"
);

const carryOut = sourceExcerpt(
  actors,
  actorsFile,
  'carry-out',
  'Start a child actor once the commit stands',
  '  carryOutConfirmedEffect(\n    instance: LoadedInstance,',
  '        error\n      );\n    }\n  }'
);

const restart = sourceExcerpt(
  actors,
  actorsFile,
  'restart',
  'Start an interrupted child actor again',
  '  #restart(\n    instance: LoadedInstance,',
  '    this.#start(instance, restart, true);\n  }'
);

const fireTimer = sourceExcerpt(
  timers,
  timersFile,
  'fire-timer',
  'Hand XState a timer’s firing',
  'const fireTimer = (',
  "  emit(instance.key, { type: 'timer_fired', timer: row.timer, accepted });\n};"
);

const runDue = sourceExcerpt(
  machine,
  machineFile,
  'run-due',
  'Fire timers, then restart child actors',
  '  async #runDue(now: number): Promise<void> {',
  '    await this.#actors.whenNoActorsAreRunning();\n  }'
);

const nextPending = sourceExcerpt(
  machine,
  machineFile,
  'next-pending',
  'Choose the alarm time',
  '  #nextPendingAt(sql: SqlStorage): number | null {',
  '    return earliestTimer(sql, options.channel) ?? null;\n  }'
);

const destroyIsDue = sourceExcerpt(
  machine,
  machineFile,
  'destroy-is-due',
  'Wait for the outbox before destroying',
  "  #destroyIsDue(phase: 'schedule' | 'alarm' = 'schedule'): boolean {",
  '    );\n  }'
);

const deliverActorEvent = sourceExcerpt(
  machine,
  machineFile,
  'deliver-actor-event',
  'Apply what a child actor sent',
  '  #deliverActorEvent(delivery: ActorEvent): void {',
  '    this.#actors.resolveIfNoActorsAreRunning();\n  }'
);

const deliverDue = sourceExcerpt(
  queue,
  queueFile,
  'deliver-due',
  'Deliver the head, one at a time',
  '  async #deliverDue(): Promise<void> {',
  '      head = this.#dueHead();\n    }\n  }'
);

const deliverHead = sourceExcerpt(
  queue,
  queueFile,
  'deliver-head',
  'One attempt of the head entry',
  '  async #deliverHead(row: EntryRow): Promise<void> {',
  '        error\n      );\n    }\n  }'
);

const settle = sourceExcerpt(
  queue,
  queueFile,
  'settle',
  'Record how an attempt ended',
  '  #settle(\n    row: EntryRow,',
  '        error,\n      });\n    }\n  }'
);

const deleteSettled = sourceExcerpt(
  queue,
  queueFile,
  'delete-settled',
  'Delete the entry and reply in one commit',
  '  #deleteSettled(',
  '      return true;\n    });\n  }'
);

const schedulerCommit = sourceExcerpt(
  engineSource,
  engineSourceFile,
  'scheduler-commit',
  'Write rows and set the alarm in one block',
  '  commit<T>(write: (sql: SqlStorage) => T): T {',
  '    this.physical.checkKnownAlarm(this.runs);\n\n    return committed.result;\n  }'
);

const writeWithAlarm = sourceExcerpt(
  physicalSource,
  physicalSourceFile,
  'write-with-alarm',
  'Update the alarm inside the write',
  '  writeWithAlarm<T>(',
  '    return { result, timer };\n  }'
);

const hasUndelivered = sourceExcerpt(
  engineSource,
  engineSourceFile,
  'has-undelivered',
  'Check both outbox tables for undelivered messages',
  '  hasUndelivered(): boolean {',
  '    });\n  }'
);

const deleteEverything = sourceExcerpt(
  engineSource,
  engineSourceFile,
  'delete-everything',
  'Delete the storage and the alarm',
  '  private async deleteEverything(waitMs: number): Promise<void> {',
  '    await Promise.all([storageDeleted, alarmDeleted]);\n  }'
);

export const walkthrough = validateWalkthrough({
  id: 'machine',
  title: 'How DurabilityMachine uses your Durable Object',
  summary:
    'DurabilityMachine keeps one snapshot row per machine instance and one row per pending timer in the object’s SQLite storage, and writes each event in one commit, together with the messages its actions stage in an outbox. Step through one event, a message and its reply, a timer, live work across an eviction, and the end of a review.',
  diagram: {
    canvas: { width: 1100, height: 1000 },
    direction: 'down',
    routing: 'auto',
    flows: {
      event: { label: 'commit an event', color: 'blue' },
      message: { label: 'deliver a message', color: 'orange' },
      live: { label: 'run live work', color: 'purple' },
      wake: { label: 'run due work', color: 'green' },
    },
    nodes: {
      caller: {
        rank: 0,
        row: 1,
        label: 'Worker',
        sublabel: 'fetch handler',
        icon: 'workers',
        tone: 'external',
      },
      timers: {
        rank: 1,
        row: 0,
        label: 'Timers',
        sublabel: 'durability_machine_timers',
        icon: 'database',
      },
      object: {
        rank: 1,
        row: 1,
        label: 'Review',
        sublabel: 'your Durable Object',
        icon: 'durable-objects',
      },
      alarm: {
        rank: 1,
        row: 2,
        label: 'Object alarm',
        sublabel: 'storage.setAlarm',
        icon: 'clock',
      },
      snapshots: {
        rank: 2,
        row: 0,
        label: 'Snapshots',
        sublabel: 'durability_machines',
        icon: 'database',
      },
      machine: {
        rank: 2,
        row: 1,
        label: 'DurabilityMachine',
        sublabel: 'in memory',
        icon: 'shield',
      },
      scheduler: {
        rank: 2,
        row: 2,
        label: 'Scheduler',
        sublabel: 'in memory',
        icon: 'shield',
      },
      collect: {
        rank: 3,
        row: 0,
        label: 'collect',
        sublabel: 'child actor',
        icon: 'workers',
      },
      outbox: {
        rank: 3,
        row: 1,
        label: 'Outbox',
        sublabel: 'DurabilityOutbox, queue mode',
        icon: 'shield',
      },
      entries: {
        rank: 3,
        row: 2,
        label: 'Entries',
        sublabel: 'durability_outbox_queue',
        icon: 'database',
      },
      reviewers: {
        rank: 4,
        row: 0.5,
        label: 'Reviewers',
        sublabel: 'REVIEWERS service',
        icon: 'browser',
        tone: 'external',
      },
      archive: {
        rank: 4,
        row: 1.5,
        label: 'R2 bucket',
        sublabel: 'ARCHIVE',
        icon: 'r2',
        tone: 'external',
      },
    },
    edges: [
      { from: 'caller', to: 'object', label: 'open()', flow: 'event' },
      {
        from: 'object',
        to: 'machine',
        label: 'start(), send()',
        flow: 'event',
      },
      { from: 'machine', to: 'snapshots', flow: 'event' },
      { from: 'machine', to: 'timers', flow: 'event' },
      { from: 'machine', to: 'outbox', label: 'stageSync()', flow: 'event' },
      { from: 'outbox', to: 'entries', flow: 'event' },
      { from: 'scheduler', to: 'alarm', label: 'setAlarm', flow: 'event' },
      {
        from: 'alarm',
        to: 'object',
        label: 'alarm()',
        flow: 'wake',
        back: true,
      },
      { from: 'scheduler', to: 'machine', label: 'runDue', flow: 'wake' },
      { from: 'scheduler', to: 'outbox', label: 'runDue', flow: 'wake' },
      { from: 'outbox', to: 'reviewers', label: 'deliver()', flow: 'message' },
      {
        from: 'outbox',
        to: 'machine',
        label: 'onDelivered',
        flow: 'message',
        back: true,
      },
      { from: 'outbox', to: 'archive', label: 'put', flow: 'message' },
      { from: 'machine', to: 'collect', label: 'start', flow: 'live' },
      { from: 'collect', to: 'reviewers', label: 'poll', flow: 'live' },
    ],
    groups: [
      {
        id: 'durable-object',
        label: 'One Durable Object per review',
        contains: [
          'object',
          'alarm',
          'snapshots',
          'machine',
          'scheduler',
          'timers',
          'collect',
          'outbox',
          'entries',
        ],
      },
    ],
  },
  details: {
    caller: {
      description:
        'The Worker’s Hono app. It takes the document ID from the path and calls the review’s object, found by that ID with getByName(), over RPC.',
      href: '/primitives/machine/',
      source: 'fetch',
    },
    object: {
      description:
        'Your class (Review in the example). The outbox and the machine are fields built from this.ctx, so both are rebuilt with every new instance. The outbox’s onDelivered sends the machine its reply, and the machine’s actions stage messages in the outbox. Its alarm() delegates to the machine’s alarm(), which runs every helper on the object’s scheduler.',
      href: '/primitives/machine/',
      source: 'review-object',
    },
    alarm: {
      description:
        'The object’s single alarm, owned by the scheduler. Every commit sets it from the earliest work of any helper, never sooner than alarmMinDelayMs, and keeps it no further than alarmMinDelayMs ahead while a stored snapshot holds a child actor. It brings the object back after an eviction.',
      href: '/primitives/scheduler/',
      source: 'next-pending',
    },
    scheduler: {
      description:
        'The object’s one scheduler, which both helpers attach to through this.ctx. Their writes go through its commit(), which sets the alarm in the same block. When work is due, from the alarm or its in-memory timer, it calls the runDue of each helper.',
      href: '/primitives/scheduler/',
      source: 'scheduler-commit',
    },
    snapshots: {
      description:
        'durability_machines: one row per machine instance, keyed by channel and key. It holds a revision, the start id of the instance, the index of the instance’s next transition, XState’s persisted snapshot as JSON, and live_work, whether a child actor in it is still active.',
      href: '/reference/storage/',
      source: 'tables',
    },
    machine: {
      description:
        'The helper has XState compute each step and writes it in one commit, carrying out XState’s effects inside it. In memory it holds the loaded snapshots and the child actors running in this instance. Eviction discards them; the rows remain.',
      href: '/primitives/machine/',
      source: 'commit-step',
    },
    timers: {
      description:
        'durability_machine_timers: one row per pending timer, keyed as XState keys it: the instance, the address of the actor that set it, and the timer’s key. It holds the occurrence of the scheduling and the time it is due.',
      href: '/reference/storage/',
      source: 'schedule-timer',
    },
    collect: {
      description:
        'Live work: a child actor made with createAsyncLogic, which collecting invokes. It runs in memory while the state is active, with a signal that aborts when the state is left. It is not retried; after an eviction it starts again from the beginning.',
      href: '/primitives/machine/',
      source: 'wait-for-verdict',
    },
    outbox: {
      description:
        'A DurabilityOutbox in queue mode, on the same scheduler. It delivers its channel’s entries one at a time, in the order they were staged, retries each with its own policy, and calls onDelivered or onDeadLettered inside the commit that deletes the entry.',
      href: '/primitives/outbox/',
      source: 'deliver-due',
    },
    entries: {
      description:
        'durability_outbox_queue: one row per entry of a channel in queue mode, ordered by position within its channel. It holds the entry’s key, the message, the attempt count and the next attempt time. An entry is never replaced or merged.',
      href: '/reference/storage/',
      source: 'settle',
    },
    reviewers: {
      description:
        'A separate service. The invite message can reach it more than once with the same entry key, so it must deduplicate on the Idempotency-Key header. collect only reads verdicts from it.',
      href: '/reference/guarantees/',
      source: 'deliver',
    },
    archive: {
      description:
        'Where the archive message is written. The message can be delivered more than once, and every delivery writes the same key with the same content.',
      href: '/reference/guarantees/',
      source: 'deliver',
    },
  },
  excerpts: [
    reviewObject,
    deliver,
    waitForVerdict,
    fetchHandler,
    reviewMachine,
    finalState,
    engineForObject,
    tables,
    register,
    start,
    apply,
    commitStep,
    carryOutEffect,
    idempotencyKey,
    writeSnapshot,
    scheduleTimer,
    cancelTimer,
    createExecution,
    checkCommits,
    readInstance,
    storedChildren,
    carryOut,
    restart,
    fireTimer,
    runDue,
    nextPending,
    destroyIsDue,
    deliverActorEvent,
    deliverDue,
    deliverHead,
    settle,
    deleteSettled,
    schedulerCommit,
    writeWithAlarm,
    hasUndelivered,
    deleteEverything,
  ],
  scenarios: [
    {
      id: 'event',
      title: 'One event, one commit',
      description:
        'Follow open() from the request to the commit that writes the snapshot, stages the invite message and sets the alarm together.',
      steps: [
        {
          id: 'fields',
          title: 'The helpers are fields of the object',
          description:
            'Review builds a DurabilityOutbox in queue mode and a DurabilityMachine from this.ctx. Both are rebuilt with every new instance of the object. There is one object per document, so the machine’s default instance is the review.',
          stage: [
            'object',
            'machine',
            'outbox',
            'durable-object',
            'focus:object',
          ],
          source: sourceFocus(
            reviewObject,
            'private readonly outbox = new DurabilityOutbox<ReviewMessage>({',
            'private readonly review = new DurabilityMachine({'
          ),
          durable: 'Nothing about the review is stored yet.',
          volatile: 'Both helpers, for this instance only.',
          status: 'normal',
        },
        {
          id: 'scheduler',
          title: 'They share one scheduler',
          description:
            'Neither helper is given a scheduler, so each asks for the one kept for this.ctx.storage. The first creates it and the second attaches to it. Both write through it, and its alarm runs both.',
          stage: ['scheduler', 'focus:scheduler'],
          source: sourceFocus(
            engineForObject,
            'const existing = objectSchedulers.get(context.storage);',
            'engine.attach(context, config);'
          ),
          durable: 'Nothing.',
          volatile:
            'The scheduler, its in-memory timer and the helpers attached to it.',
          status: 'normal',
        },
        {
          id: 'tables',
          title: 'Four tables in the object’s SQLite',
          description:
            'Each helper applies its migrations when it is constructed. The machine has durability_machines, one row per instance, durability_machine_timers, one row per pending timer, and durability_machine_deletions, one row per channel. The outbox keeps queue-mode entries in durability_outbox_queue, one row per entry. None has a secondary index.',
          stage: ['snapshots', 'timers', 'entries', 'focus:snapshots'],
          source: sourceFocus(
            tables,
            'CREATE TABLE durability_machines (',
            'PRIMARY KEY (channel, machine, source, timer)'
          ),
          durable: 'The four tables, empty.',
          volatile: 'Nothing.',
          status: 'commit',
        },
        {
          id: 'open',
          title: 'A Worker opens the review',
          description:
            'The Worker’s Hono route gets the review’s object by document ID and calls open() with the reviewers. open() calls start(input), which enters the initial state only when no snapshot is stored, so a second call returns the review as it is.',
          stage: ['caller', 'flow:event'],
          source: sourceFocus(
            fetchHandler,
            "app.post('/:documentId/open', async (context) => {",
            'await review.open({ documentId, reviewers: reviewers.output })\n  );'
          ),
          durable: 'Nothing until the commit.',
          volatile: 'The RPC call, which waits for start() to return.',
          status: 'normal',
        },
        {
          id: 'compute',
          title: 'XState computes the step',
          description:
            'start() asks XState’s execution for the initial transition; send() asks it for transition(). XState returns the next snapshot and a list of XState’s effects, and runs none of them. Entering inviting gives one: the invite action.',
          stage: ['focus:machine'],
          source: sourceFocus(
            start,
            'const execution = this.#instances.newExecution(instance, 0);',
            'const [next, effects] = execution.initialTransition(input);'
          ),
          durable: 'Nothing yet.',
          volatile: 'The next snapshot and XState’s effects.',
          status: 'normal',
        },
        {
          id: 'commit',
          title: 'One synchronous commit writes it',
          description:
            'commitStep() writes the step through the scheduler’s commit(): one synchronous block that joins whatever the caller wrote in the same turn. If anything in it throws, nothing is written and the snapshot in memory is unchanged.',
          stage: ['focus:machine'],
          source: sourceFocus(
            commitStep,
            'const afterCommit = instances.commit(instance, (sql) => {'
          ),
          durable: 'Nothing until the block ends.',
          volatile: 'The open commit.',
          status: 'commit',
        },
        {
          id: 'action',
          title: 'The action runs inside the commit',
          description:
            'XState’s effects are carried out in order inside the commit. An action runs at once, with its id recorded as the running action. It must be synchronous.',
          stage: ['focus:machine'],
          source: sourceFocus(
            carryOutEffect,
            "if (effect.kind === 'action') {",
            'this.#runAction(effect);'
          ),
          durable: 'Whatever the action writes, inside the commit.',
          volatile: 'The id of the running action.',
          status: 'commit',
        },
        {
          id: 'stage',
          title: 'The invite action stages a message',
          description:
            'The example’s invite action calls stageSync() on the outbox with the invitation. The action’s idempotency key is the entry’s key.',
          stage: ['flow:event'],
          source: sourceFocus(
            reviewObject,
            'invite: (invitation) => {',
            '...invitation,'
          ),
          durable: 'The entry, inside the commit.',
          volatile: 'Nothing.',
          status: 'commit',
        },
        {
          id: 'key',
          title: 'The idempotency key names the entry',
          description:
            'The key is the machine’s id, the instance’s start id, fresh for each start, and XState’s id of the action, <transition index>:<effect index>. No other action of the instance has it, and an action never runs twice, so no other entry gets this key.',
          stage: ['focus:entries'],
          source: sourceFocus(
            idempotencyKey,
            'const address = key === defaultKey ? machine.id : `${machine.id}/${key}`;',
            'return `${address}:${commit.startId}:${commit.runningActionEffectId}`;'
          ),
          durable: 'The entry’s key, stored with the entry.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'join',
          title: 'The entry joins the machine’s commit',
          description:
            'stageSync() writes through the same scheduler’s commit(). A commit made inside another one joins it, so the entry is written in the machine’s commit and rolls back with it.',
          stage: ['focus:scheduler'],
          source: sourceFocus(
            schedulerCommit,
            'if (this.commitDepth > 0 || this.physical.readingAlarm) {',
            'return this.transactionSync(write);'
          ),
          durable: 'The entry row, in the same commit as the step.',
          volatile: 'Nothing.',
          status: 'commit',
        },
        {
          id: 'snapshot',
          title: 'The snapshot row is the next revision',
          description:
            'After XState’s effects, the commit writes XState’s persisted snapshot as the next revision of the instance’s row, with the index of its next transition.',
          stage: ['focus:snapshots'],
          source: sourceFocus(
            writeSnapshot,
            'const nextRevision =',
            'const written = writeMachine(sql, {'
          ),
          durable: 'The snapshot row in inviting, at revision 1.',
          volatile:
            'The snapshot in memory, set inside the same synchronous block.',
          status: 'commit',
        },
        {
          id: 'alarm',
          title: 'The alarm is set in the same block',
          description:
            'Before the block ends, the scheduler asks each helper when it next has work, and sets the object’s alarm from the earliest, never sooner than alarmMinDelayMs from now. The new entry is due now. The rows and the alarm change commit or roll back together.',
          stage: ['alarm', 'focus:alarm'],
          source: sourceFocus(
            writeWithAlarm,
            'const written = write(this.engine.sql);',
            'this.armKnownAlarm(pending.physical, runs);'
          ),
          durable: 'The alarm, committed with the snapshot row and the entry.',
          volatile:
            'An in-memory timer for the entry, which is due before the alarm.',
          status: 'commit',
        },
        {
          id: 'check',
          title: 'Work after the commit waits until it stands',
          description:
            'In a microtask, after the synchronous code around the commit has finished, the helper reads the stored revision. If the caller’s transaction rolled back, it reads the snapshot again and drops the commit’s work. Otherwise it tells subscribers and starts or stops child actors.',
          stage: ['focus:machine'],
          source: sourceFocus(
            checkCommits,
            'this.sync(instance);',
            'this.#hooks.performTask(instance, task);'
          ),
          durable: 'Unchanged.',
          volatile: 'The commit’s work, carried out in memory.',
          status: 'normal',
        },
        {
          id: 'refused',
          title: 'An event the state has no transition for writes nothing',
          description:
            'For such an event XState returns the same snapshot. Nothing is committed, send() returns accepted: false, and the refusal is reported as event_refused. The example’s withdraw() returns that answer, and the Worker turns false into a 409.',
          stage: ['flow:event'],
          source: sourceFocus(
            apply,
            'const accepted = !isUnhandled(previous, computed) && next !== previous;',
            'if (accepted || effects.length > 0 || firedTimer !== undefined) {'
          ),
          durable: 'Unchanged.',
          volatile: 'An event_refused lifecycle event.',
          status: 'normal',
        },
      ],
    },
    {
      id: 'message',
      title: 'A message and its reply',
      description:
        'How the outbox delivers the invite message, retries it, delivers it again after an eviction, and hands its reply to the machine.',
      steps: [
        {
          id: 'deliver-due',
          title: 'The outbox delivers the head entry',
          description:
            'The entry was due at once, so the scheduler’s in-memory timer starts a run. The run delivers the channel’s oldest entry, waits for it to settle, then reads the next. Entries are delivered one at a time, in the order their transitions committed.',
          stage: ['*', 'focus:outbox'],
          source: sourceFocus(
            deliverDue,
            'let head = this.#dueHead();',
            'await this.#deliverHead(head);'
          ),
          durable: 'The entry, due now.',
          volatile: 'The run and its permit.',
          status: 'normal',
        },
        {
          id: 'entry',
          title: 'deliver receives the entry',
          description:
            'The entry carries its key, the message, the attempt number and a signal that aborts after attemptTimeoutMs (60 seconds by default). Starting an attempt writes nothing.',
          stage: ['focus:outbox'],
          source: sourceFocus(
            deliverHead,
            'const entry: QueuedOutboxEntry<Value> = {',
            'signal: controller.signal,'
          ),
          durable: 'The entry, unchanged.',
          volatile: 'The attempt and its signal.',
          status: 'normal',
        },
        {
          id: 'call',
          title: 'deliver calls the reviewers service',
          description:
            'The example prefixes the entry’s key with the object ID so that different objects cannot send the same Idempotency-Key header. A response that is not OK throws.',
          stage: ['reviewers', 'flow:message'],
          source: sourceFocus(
            deliver,
            'const response = await this.env.REVIEWERS.fetch(',
            "headers: { 'Idempotency-Key': `${this.ctx.id}:${key}` },"
          ),
          durable: 'Nothing until the attempt settles.',
          volatile: 'The request and its signal.',
          status: 'normal',
        },
        {
          id: 'retry',
          title: 'A failed attempt writes one row',
          description:
            'A failure before the last attempt updates the entry: its attempt count, the next attempt time from the retry policy, and the error. The machine is not involved and stays in inviting.',
          stage: ['focus:entries'],
          source: sourceFocus(
            settle,
            'const retried = this.#engine.commit((sql) =>',
            'retryEntry(sql, this.#settings.channel, row, {'
          ),
          durable:
            'The entry’s attempt, next attempt time and last error, and the alarm.',
          volatile: 'Nothing; the run ends until the retry is due.',
          status: 'commit',
        },
        {
          id: 'evicted',
          title: 'The object is evicted during an attempt',
          description:
            'Assume the service received the invitation, but the runtime evicts the object before the response arrives. Nothing of the attempt was written.',
          stage: ['flow:message'],
          source: sourceFocus(
            deliverHead,
            'const delivery = await this.#callDeliver(entry, controller);'
          ),
          durable: 'The entry, as it was before the attempt, and the alarm.',
          volatile: 'The attempt, and whether the service answered.',
          status: 'failure',
        },
        {
          id: 'again',
          title: 'The next instance delivers it again',
          description:
            'The alarm brings the object back. Review’s alarm() delegates to the machine’s, which runs the scheduler’s alarm for every helper. The entry is still the head, so it is delivered again with the same key and the same attempt number.',
          stage: ['flow:wake'],
          source: sourceFocus(
            reviewObject,
            'alarm(alarmInfo?: AlarmInvocationInfo) {',
            'return this.review.alarm(alarmInfo);'
          ),
          durable: 'The same entry and key.',
          volatile: 'New helpers with nothing running.',
          status: 'recovery',
        },
        {
          id: 'receiver',
          title: 'The reviewers service must deduplicate',
          description:
            'The second request carries the same Idempotency-Key. Only the service’s own check of that key prevents a second invitation; nothing in the object records what the service did.',
          stage: ['focus:reviewers'],
          source: sourceFocus(
            deliver,
            "headers: { 'Idempotency-Key': `${this.ctx.id}:${key}` },"
          ),
          durable:
            'Whether the invitation was sent is recorded only by the service, if at all.',
          volatile: 'Nothing from the first attempt survived.',
          status: 'gap',
        },
        {
          id: 'settle',
          title: 'The reply runs inside the commit that deletes the entry',
          description:
            'When deliver returns, one commit deletes the entry and calls onDelivered. Whatever onDelivered writes commits with the deletion, or not at all. It must be synchronous.',
          stage: ['focus:entries'],
          source: sourceFocus(
            deleteSettled,
            'if (!deleteEntry(sql, this.#settings.channel, row)) {',
            'const returned: unknown = callHandler();'
          ),
          durable: 'Nothing until the commit ends.',
          volatile: 'The reply.',
          status: 'commit',
        },
        {
          id: 'invited',
          title: 'onDelivered sends INVITED',
          description:
            'The example’s onDelivered sends the machine INVITED. The machine’s commit joins the outbox’s, so the entry’s deletion, the snapshot in collecting and the deadline timer row are written together, with one alarm change.',
          stage: ['flow:message'],
          source: sourceFocus(
            reviewObject,
            'onDelivered: ({ value: message }) => {',
            'invited: message.reviewers.length,'
          ),
          durable:
            'No entry, the snapshot in collecting, and the deadline timer row.',
          volatile: 'collect, started once the commit stands.',
          status: 'commit',
        },
        {
          id: 'twice',
          title: 'A reply can repeat, and commits once',
          description:
            'If the object stops before that commit stands, the entry’s deletion and INVITED are lost together. The entry is delivered again, onDelivered runs again, and the review, still in inviting, takes INVITED then. Only inviting has a transition for INVITED, so a repeat that found the review in collecting would write nothing.',
          stage: ['focus:machine'],
          source: sourceFocus(
            reviewMachine,
            'INVITED: ({ event }) => ({',
            "target: 'collecting',"
          ),
          durable: 'One committed INVITED, and no entry.',
          volatile: 'The onDelivered call of the lost commit.',
          status: 'recovery',
        },
        {
          id: 'dead-letter',
          title: 'A dead letter becomes INVITE_FAILED',
          description:
            'After the last attempt (5 by default), or on a NonRetryableError, the entry is deleted and onDeadLettered runs in that commit. The example sends INVITE_FAILED, and the review moves to failed, a final state.',
          stage: ['focus:outbox'],
          source: sourceFocus(
            settle,
            'const error = serializeError(delivery.error);',
            'onDeadLettered.call(this.#settings, entry, error)'
          ),
          durable: 'No entry, and the snapshot in failed.',
          volatile: 'The error, passed to onDeadLettered.',
          status: 'failure',
        },
      ],
    },
    {
      id: 'timer',
      title: 'A timer',
      description:
        'How collecting’s deadline is written as a row, deleted when the state is left, and fired by the scheduler when it is due.',
      steps: [
        {
          id: 'deadline',
          title: 'collecting has a deadline',
          description:
            'collecting’s timeout is deadline, one week from the machine’s delays. XState schedules it when the state is entered and cancels it when the state is left.',
          stage: ['*', 'focus:machine'],
          source: sourceFocus(
            reviewMachine,
            "timeout: 'deadline',",
            "onTimeout: { target: 'expired' },"
          ),
          durable: 'Nothing yet.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'schedule',
          title: 'XState asks its host to schedule it',
          description:
            'While the commit that enters collecting carries out XState’s effects, XState calls scheduleTimer on its host. It passes the address of the actor that set the timer, the timer’s key and its delay.',
          stage: ['focus:machine'],
          source: sourceFocus(
            createExecution,
            'scheduleTimer: (source, timer, delayMs) => {',
            'host.scheduleTimer(source.address, timer, delayMs);'
          ),
          durable: 'Nothing yet.',
          volatile: 'The open commit.',
          status: 'normal',
        },
        {
          id: 'row',
          title: 'The timer is a row',
          description:
            'The helper writes a row keyed as XState keys the timer: the instance, the actor’s address and the timer’s key. It holds the occurrence of this scheduling and the time it is due. It is written in the same commit as the snapshot.',
          stage: ['focus:timers'],
          source: sourceFocus(
            scheduleTimer,
            'const name = timerName(timer);',
            'dueAt,'
          ),
          durable: 'The timer row, due in a week.',
          volatile: 'Nothing.',
          status: 'commit',
        },
        {
          id: 'earliest',
          title: 'The alarm comes from the earliest timer',
          description:
            'When the scheduler sets the alarm, the machine answers with its earliest timer. While collect runs, a stored child actor keeps the alarm closer, as the next scenario shows.',
          stage: ['focus:alarm'],
          source: sourceFocus(
            nextPending,
            'return earliestTimer(sql, options.channel) ?? null;'
          ),
          durable: 'The alarm.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'cancel',
          title: 'Leaving the state deletes it',
          description:
            'If WITHDRAW or a verdict leaves collecting first, XState cancels the timer in that transition, and the helper deletes its row in the same commit.',
          stage: ['focus:timers'],
          source: sourceFocus(
            cancelTimer,
            'const cancelled = deleteTimer(commit.sql, {'
          ),
          durable: 'No timer row.',
          volatile: 'A timer_cancelled lifecycle event.',
          status: 'commit',
        },
        {
          id: 'due',
          title: 'When it is due, the scheduler calls runDue',
          description:
            'Once the deadline is due, the next alarm invocation calls the runDue that each helper registered with the scheduler. While collect keeps an invocation open, that is the one after the next handoff.',
          stage: ['flow:wake'],
          source: sourceFocus(register, 'runDue: (now) => this.#runDue(now),'),
          durable: 'The timer row, now due.',
          volatile: 'The alarm invocation.',
          status: 'normal',
        },
        {
          id: 'fire',
          title: 'The helper hands XState the firing',
          description:
            'For each due row, earliest first, the helper builds XState’s timer event from the row’s key and occurrence, and applies it like any other event.',
          stage: ['focus:machine'],
          source: sourceFocus(
            fireTimer,
            'const firing: EventObject & { occurrence?: number } = {',
            "type: 'xstate.timer',"
          ),
          durable: 'Nothing until the commit.',
          volatile: 'The timer event.',
          status: 'normal',
        },
        {
          id: 'stands',
          title: 'XState decides if the timer still stands',
          description:
            'XState drops a firing whose occurrence it no longer holds as pending. Here the deadline is still pending, so collecting moves to expired.',
          stage: ['focus:machine'],
          source: sourceFocus(
            fireTimer,
            'const accepted = transitions.apply({',
            'row,'
          ),
          durable: 'Nothing until the commit.',
          volatile: 'The next snapshot, in expired.',
          status: 'normal',
        },
        {
          id: 'deleted',
          title: 'The row goes in the same commit',
          description:
            'The commit of that step deletes the timer’s row first, whether XState took the firing or not. A later scheduling of the same key has another occurrence, and its row stays.',
          stage: ['focus:timers'],
          source: sourceFocus(
            commitStep,
            'if (firedTimer !== undefined) {',
            'deleteFiredTimer(sql, this.#options.channel, firedTimer);'
          ),
          durable: 'The snapshot in expired, and no timer row.',
          volatile: 'A timer_fired lifecycle event.',
          status: 'commit',
        },
      ],
    },
    {
      id: 'live-work',
      title: 'Live work across an eviction',
      description:
        'An illustrative eviction while collect runs: the alarm keeps the object awake, and the next instance starts collect again.',
      steps: [
        {
          id: 'invoke',
          title: 'collecting invokes collect',
          description:
            'collect is made with createAsyncLogic, so it is live work: a child actor that runs in memory while collecting is active. The Durable Object provides it, because it has the bindings.',
          stage: ['*', 'focus:machine'],
          source: sourceFocus(reviewMachine, 'invoke: {', "src: 'collect',"),
          durable: 'Nothing yet.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'stored',
          title: 'The child actor is part of the snapshot',
          description:
            'XState’s persisted snapshot holds the child actor with its input. The row’s live_work column repeats whether a child actor in it is still active, so those instances are found without parsing every snapshot.',
          stage: ['focus:snapshots'],
          source: sourceFocus(
            storedChildren,
            'Object.values(persisted.children).some(',
            "(child) => child.snapshot.status === 'active'"
          ),
          durable: 'The snapshot with collect and its input, and live_work 1.',
          volatile: 'Nothing is running yet.',
          status: 'commit',
        },
        {
          id: 'start',
          title: 'It starts after the commit stands',
          description:
            'XState’s start of the child actor waits as work for after the commit. Once the check finds the commit standing, the helper starts the actor in memory.',
          stage: ['collect', 'flow:live'],
          source: sourceFocus(
            carryOut,
            "if (effect.type === '@xstate.start') {",
            'this.#start(instance, { ...identity, effect }, false);'
          ),
          durable: 'Unchanged.',
          volatile: 'The running child actor and its signal.',
          status: 'normal',
        },
        {
          id: 'poll',
          title: 'collect polls for a verdict',
          description:
            'The example asks the reviewers service for a verdict every 30 seconds until it has one. Nothing about the polling is stored.',
          stage: ['focus:collect'],
          source: sourceFocus(
            waitForVerdict,
            'for (;;) {',
            'await scheduler.wait(pollMs, { signal });'
          ),
          durable: 'Nothing.',
          volatile: 'The request and the wait.',
          status: 'normal',
        },
        {
          id: 'close',
          title: 'The alarm stays close',
          description:
            'While a stored snapshot holds a child actor, the machine reports work that is already due. Every commit therefore keeps the alarm no further than alarmMinDelayMs (15 seconds by default) ahead, though the deadline is a week away.',
          stage: ['focus:alarm'],
          source: sourceFocus(
            nextPending,
            'if (this.#destroyIsDue() || instances.keysWithLiveWork().size > 0) {',
            'return alreadyDue;'
          ),
          durable: 'The alarm, at most alarmMinDelayMs away.',
          volatile: 'The keys of instances that hold live work.',
          status: 'normal',
        },
        {
          id: 'held',
          title: 'The alarm invocation stays open',
          description:
            'When that alarm fires, the machine’s runDue returns only once no child actor runs, so the alarm invocation stays open while collect runs. Before the wall-time limit the scheduler hands off to a new alarm.',
          stage: ['flow:wake'],
          source: sourceFocus(
            runDue,
            'await this.#actors.whenNoActorsAreRunning();'
          ),
          durable:
            'The alarm being handled, which the platform delivers again if the object dies.',
          volatile: 'The open alarm invocation.',
          status: 'normal',
        },
        {
          id: 'evicted',
          title: 'The object is evicted',
          description:
            'Assume the runtime evicts the object while collect is polling. The child actor and the alarm invocation are gone. The invocation did not finish, so the platform delivers the alarm again.',
          stage: ['flow:live'],
          source: sourceFocus(
            waitForVerdict,
            'const response = await this.env.REVIEWERS.fetch('
          ),
          durable:
            'The snapshot row, which still holds collect, and the deadline timer row.',
          volatile: 'The child actor and everything it held.',
          status: 'failure',
        },
        {
          id: 'found',
          title: 'The next instance finds the child actor',
          description:
            'The new instance reads the rows with live_work set. XState restores each snapshot and returns the start of its child actors, which the helper keeps to run again.',
          stage: ['focus:snapshots'],
          source: sourceFocus(
            readInstance,
            "if (effect.kind === 'builtin' && effect.type === '@xstate.start') {",
            'instance.pendingActorRestarts.push({ ...restored, effect });'
          ),
          durable: 'The snapshot row, unchanged.',
          volatile: 'The child actors to start again.',
          status: 'recovery',
        },
        {
          id: 'timers-first',
          title: 'Due timers fire first',
          description:
            'On that wake, runDue fires due timers before it starts anything again. If the deadline passed meanwhile, collecting is left for expired, and collect is not started.',
          stage: ['focus:timers'],
          source: sourceFocus(
            runDue,
            'fireDueTimers(this.#modules, now);',
            'this.#actors.restartInterrupted(now);'
          ),
          durable: 'The deadline timer row, if it is not yet due.',
          volatile: 'Nothing running yet.',
          status: 'recovery',
        },
        {
          id: 'interrupted',
          title: 'The machine hears of the interruption',
          description:
            'Before it starts the actor again, the helper sends the machine durability.interrupted with the actor’s id. The review machine has no transition for it, so it stays in collecting.',
          stage: ['focus:machine'],
          source: sourceFocus(
            restart,
            'transitions.apply({',
            'event: interruptedEvent(effect.id),'
          ),
          durable: 'Unchanged, since the event is refused.',
          volatile: 'An actor_interrupted lifecycle event.',
          status: 'recovery',
        },
        {
          id: 'restart',
          title: 'collect starts again',
          description:
            'If the state still holds the actor, it is started again with the same input. The new run knows nothing of the first.',
          stage: ['flow:live'],
          source: sourceFocus(restart, 'this.#start(instance, restart, true);'),
          durable: 'The snapshot row, unchanged.',
          volatile: 'A new run of collect.',
          status: 'recovery',
        },
        {
          id: 'safe',
          title: 'Live work must be safe to run again',
          description:
            'Here a repeat costs one more poll. Live work that changes something outside the object can repeat that change; make such a change a message instead.',
          stage: ['focus:collect'],
          source: sourceFocus(
            reviewObject,
            '// An eviction ends it; the next wake of the object starts it again,',
            '// so it must be safe to run from the beginning.'
          ),
          durable: 'Only the child actor’s input.',
          volatile: 'Whatever the first run had done.',
          status: 'gap',
        },
        {
          id: 'result',
          title: 'The result comes back as an event',
          description:
            'When collect returns a verdict, XState sends its machine xstate.done.actor with the output. The event reaches the helper through its host.',
          stage: ['flow:live'],
          source: sourceFocus(
            createExecution,
            'enqueueRootEvent: host.deliverActorEvent,'
          ),
          durable: 'Nothing until the commit.',
          volatile: 'The verdict.',
          status: 'normal',
        },
        {
          id: 'applied',
          title: 'The result is applied in one commit',
          description:
            'The helper applies the event like any other. One commit writes the final snapshot, deletes the deadline timer row and stages the archive message. XState drops a result whose state was left meanwhile.',
          stage: ['focus:machine'],
          source: sourceFocus(
            deliverActorEvent,
            'transitions.apply(delivery);'
          ),
          durable:
            'The final snapshot, no timer row, and the archive entry; live_work 0.',
          volatile: 'Nothing is running for the review.',
          status: 'commit',
        },
      ],
    },
    {
      id: 'done',
      title: 'The end of the review',
      description:
        'How a final state stages the archive message, and how destroyOnDone waits for the outbox to deliver it before it deletes the object’s storage.',
      steps: [
        {
          id: 'verdict',
          title: 'The verdict picks a final state',
          description:
            'collect’s output decides between approved and rejected. Both are final states, as are expired, withdrawn and failed.',
          stage: ['*', 'focus:machine'],
          source: sourceFocus(
            reviewMachine,
            'onDone: ({ event }) => ({',
            "target: event.output.approved ? 'approved' : 'rejected',"
          ),
          durable: 'Nothing until the commit.',
          volatile: 'The verdict.',
          status: 'normal',
        },
        {
          id: 'archive-action',
          title: 'The final state enqueues the archive action',
          description:
            'Entering any final state enqueues the archive action with the outcome. Like invite, it runs inside the transition’s commit.',
          stage: ['focus:machine'],
          source: sourceFocus(finalState, 'enq(actions.archive, {'),
          durable: 'Nothing until the commit.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'archive-stage',
          title: 'The archive action stages a message',
          description:
            'It stages the outcome in the same outbox, under its own idempotency key. The channel delivers it after every entry staged before it.',
          stage: ['focus:entries'],
          source: sourceFocus(
            reviewObject,
            'archive: (outcome) => {',
            '...outcome,'
          ),
          durable: 'The final snapshot and the archive entry.',
          volatile: 'Nothing.',
          status: 'commit',
        },
        {
          id: 'waits',
          title: 'destroyOnDone waits for the outbox',
          description:
            'The default instance is done. With afterDeliveries, the storage is destroyed only once no helper on the scheduler holds an undelivered message.',
          stage: ['focus:machine'],
          source: sourceFocus(
            destroyIsDue,
            "if (instance?.snapshot?.status !== 'done') {",
            "options.destroyOnDone === 'discardDeliveries' || !engine.hasUndelivered()"
          ),
          durable: 'The final snapshot and the archive entry.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'undelivered',
          title: 'The outbox still holds an entry',
          description:
            'The scheduler checks both outbox tables, including channels that are no longer attached.',
          stage: ['focus:scheduler'],
          source: sourceFocus(
            hasUndelivered,
            "['durability_outbox', 'durability_outbox_queue'].some"
          ),
          durable: 'The archive entry.',
          volatile: 'Nothing.',
          status: 'normal',
        },
        {
          id: 'put',
          title: 'The outbox delivers the archive message',
          description:
            'deliver writes the message to the R2 bucket under the document’s key. onDelivered does nothing for it, so its commit only deletes the entry.',
          stage: ['archive', 'flow:message'],
          source: sourceFocus(
            deliver,
            "if (message.kind === 'archive') {",
            'JSON.stringify(message)'
          ),
          durable: 'No entry.',
          volatile: 'The put.',
          status: 'commit',
        },
        {
          id: 'destroy',
          title: 'The deletion makes the destruction due',
          description:
            'In the commit that deletes the entry, the machine reports work that is already due, so the scheduler runs it at once. runDue finds the destruction due and calls the scheduler’s destroy().',
          stage: ['focus:machine'],
          source: sourceFocus(
            runDue,
            "if (this.#destroyIsDue('alarm')) {",
            'await this.#modules.engine.destroy();'
          ),
          durable: 'Unchanged until the deletion.',
          volatile: 'The destroy call.',
          status: 'normal',
        },
        {
          id: 'wipe',
          title: 'Every row and the alarm go together',
          description:
            'destroy() stops every helper, waits up to 30 seconds for work in flight, then calls deleteAll() and deleteAlarm() in one turn, so they commit together.',
          stage: ['focus:scheduler'],
          source: sourceFocus(
            deleteEverything,
            'this.destroyed = true;',
            'await Promise.all([storageDeleted, alarmDeleted]);'
          ),
          durable: 'Nothing: every table and the alarm are gone.',
          volatile: 'The instance, which throws on further writes.',
          status: 'commit',
        },
        {
          id: 'after',
          title: 'This instance keeps the final snapshot',
          description:
            'snapshot still reads the final snapshot from memory, and start() and send() throw. The example’s withdraw() checks the status first. The next instance of the object starts with empty storage.',
          stage: ['focus:object'],
          source: sourceFocus(
            reviewObject,
            "if (this.review.snapshot?.status !== 'active') {",
            'return false;'
          ),
          durable: 'Nothing.',
          volatile: 'The final snapshot, until eviction.',
          status: 'normal',
        },
        {
          id: 'repeat',
          title: 'An eviction before the deletion repeats the put',
          description:
            'If the object is evicted after the put but before the entry is deleted, the next instance delivers the archive message again. The second put writes the same key with the same content.',
          stage: ['focus:archive'],
          source: sourceFocus(deliver, '`reviews/${message.documentId}.json`,'),
          durable: 'The final snapshot and the archive entry.',
          volatile: 'That the put succeeded, recorded nowhere.',
          status: 'gap',
        },
      ],
    },
  ],
} satisfies ArchitectureWalkthrough);
