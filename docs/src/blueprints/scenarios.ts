type Scene = {
  label: string;
  states: [string, string, string];
  explanation: string;
};

type Drawing = {
  slug: string;
  stations: [string, string, string];
  notes: [string, string, string];
  scenes: Scene[];
};

export const drawings: Drawing[] = [
  {
    slug: 'client',
    stations: ['Browser memory', 'Subscription', 'Application view'],
    notes: [
      'Last sequence + pending calls',
      'Resubscribe after backoff',
      'Events or snapshot',
    ],
    scenes: [
      {
        label: 'Reconnect and replay',
        states: ['DROP · LAST 42', 'SINCE 42 · 43, 44', 'APPLY 43 THEN 44'],
        explanation:
          'The tab retains its cursor through a disconnect. After jittered backoff, the server can replay the retained events for subscribed names.',
      },
      {
        label: 'History trimmed',
        states: ['DROP · LAST 42', 'GAP · RESYNC', 'APP LOADS SNAPSHOT'],
        explanation:
          'History no longer covers the gap. on.resync names the affected subscriptions. Your handler must reload authoritative state, not replay mutations.',
      },
      {
        label: 'Lose an RPC reply',
        states: ['SENT · NO REPLY', 'DROP · REJECT CALL', 'OUTCOME UNKNOWN'],
        explanation:
          'The sent call rejects with SocketConnectionLostError. Reconnecting does not resend it: the remote effect may already have happened.',
      },
      {
        label: 'Reload tab',
        states: ['CURSOR LOST', 'FIRST SUBSCRIPTION', 'APP LOADS SNAPSHOT'],
        explanation:
          'A page reload discards the connection. The first event subscription opens a new socket lazily and requires a fresh snapshot.',
      },
    ],
  },
  {
    slug: 'schedule',
    stations: ['Tick cursor', 'Run slots · limit 2', 'Outcome delivery'],
    notes: [
      'Advance + insert atomically',
      'One attempt per tick',
      'Persist before onOutcome',
    ],
    scenes: [
      {
        label: 'Overlap ticks',
        states: ['10:00 → 10:01', '00 + 01 RUNNING', '01 ACK · 00 RUNNING'],
        explanation:
          'While the 10:00 run is active the next tick gets its own slot. The faster 10:01 run reports first. Acknowledgement deletes only its row.',
      },
      {
        label: 'Miss three ticks',
        states: ['DUE 10:00–10:02', 'RUN 10:00 ONLY', 'COMPLETE · ACK'],
        explanation:
          'On waking at 10:02:30, a minute schedule with no jitter records the earliest missed tick and moves its cursor to 10:03 in the same transaction.',
      },
      {
        label: 'Evict mid-run',
        states: ['TICK RECORDED', 'LIVE SLOT LOST', 'REPORT ERRORED'],
        explanation:
          'The next pass finds a running row with no owner. ScheduledRunInterruptedError is reported instead of repeating the run. Effects may have happened.',
      },
      {
        label: 'Lose acknowledgement',
        states: ['TICK RECORDED', 'RUN COMPLETE', 'RETRY OUTCOME ONLY'],
        explanation:
          'A failed onOutcome delivery retries within its attempt budget. Deduplicate by run identity. Acknowledgement or exhaustion removes the row.',
      },
    ],
  },
  {
    slug: 'tracker',
    stations: ['Source records', 'Handle in memory', 'Wait result'],
    notes: [
      'Jobs + alarms · no copy',
      'Source / ID / generation',
      'No polling loop',
    ],
    scenes: [
      {
        label: 'Wait for a job',
        states: ['JOBS · A · G1', 'WATCH THEN READ', 'COMPLETED'],
        explanation:
          'list visits sources in configured order. A job handle installs its watch before reading. The source commits completion and notifies the waiter.',
      },
      {
        label: 'Replace an alarm',
        states: ['ALARMS · RENEW · G1', 'WAIT G1 · G2 ARRIVES', 'NOT_FOUND'],
        explanation:
          'The alarm source replaces the occurrence. The old handle checks its generation and cannot follow the new reminder.',
      },
      {
        label: 'Lose a watch',
        states: ['JOBS · A · G1', 'EVICTION · WATCH LOST', 'REACQUIRE HANDLE'],
        explanation:
          'The job survives in its source, not in the tracker. The wait is interrupted. Call get again and verify the generation before waiting again.',
      },
      {
        label: 'Reach timeout',
        states: [
          'CUSTOM · PENDING',
          'NO WATCH · TIMER',
          'READ AGAIN · PENDING',
        ],
        explanation:
          'A custom source without watch is read again at timeout. The caller gets the latest state, which can still be pending.',
      },
    ],
  },
  {
    slug: 'semaphore-queue',
    stations: ['Client queue', 'Permit accounting', 'Admitted work'],
    notes: ['SQLite · arrival order', 'Shared holder budget', 'Stable item ID'],
    scenes: [
      {
        label: 'Confirm a grant',
        states: [
          'A THEN B QUEUED',
          'A CLAIMING · SYNC',
          'A ADMITTED · B WAITS',
        ],
        explanation:
          'For one group with one grant, the oldest item claims first. The claim and outbox report commit together. Holder confirmation precedes admission and admit().',
      },
      {
        label: 'Draw from lease',
        states: ['B QUEUED', 'LOCAL LEASE DRAW', 'B ADMITTED'],
        explanation:
          'Capacity was reserved at the holder. Draw locally and commit admission without waiting for another confirmation. Report cumulative counts through the outbox.',
      },
      {
        label: 'Retry admission',
        states: ['A ADMITTED', 'ADMIT REPLY LOST', 'RETRY SAME ID'],
        explanation:
          'Admission is durable before admit runs. If the callback fails, it can run again. Use the same item ID to register an idempotent operation.',
      },
      {
        label: 'Recover a release',
        states: ['A STILL CHARGED', 'FINISHED FINDS A', 'RELEASE · SYNC'],
        explanation:
          'A completion hook was missed. Configured finished(ids) checks authoritative results after admit returns. Release updates the cumulative report for the holder.',
      },
    ],
  },
];
