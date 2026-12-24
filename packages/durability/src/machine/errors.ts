import { defineCause } from '../shared/errors.ts';

export class MachineSnapshotError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'MachineSnapshotError';

    defineCause(this, cause);
  }
}

/** Thrown for an XState feature a durable machine does not support. */
export class MachineUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MachineUnsupportedError';
  }
}

export class MachineActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MachineActionError';
  }
}

export class MachineNotStartedError extends Error {
  constructor(key: string | undefined) {
    super(
      key === undefined
        ? 'The machine has not been started'
        : `The machine instance "${key}" has not been started`
    );
    this.name = 'MachineNotStartedError';
  }
}

export class MachineTransitionInProgressError extends Error {
  constructor() {
    super(
      'A transition of this machine is in progress; raise the event from the machine instead'
    );
    this.name = 'MachineTransitionInProgressError';
  }
}
