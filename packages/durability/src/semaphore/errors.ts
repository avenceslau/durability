/** A malformed or unexpected semaphore message. */
export class SemaphoreProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SemaphoreProtocolError';
  }
}
