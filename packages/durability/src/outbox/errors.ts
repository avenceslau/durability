/** Error recorded when an outbox `publish` call exceeds its configured timeout. */
export class OutboxTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Outbox publication timed out after ${timeoutMs}ms`);
    this.name = 'OutboxTimeoutError';
  }
}
