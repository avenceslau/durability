export class LogAppendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogAppendError';
  }
}

export class LogTruncatedError extends Error {
  constructor(
    readonly requestedOffset: number,
    readonly oldestOffset: number
  ) {
    super(
      `Log offset ${requestedOffset} was trimmed; the oldest retained offset is ${oldestOffset}`
    );
    this.name = 'LogTruncatedError';
  }
}

/**
 * Thrown when settling a lease that no longer exists, was already settled, or
 * was reclaimed by another worker. A stale ack must fail loudly rather than
 * advance a range someone else now owns.
 */
export class LogLeaseError extends Error {
  constructor(batchId: string) {
    super(`Log lease "${batchId}" is not held`);
    this.name = 'LogLeaseError';
  }
}
