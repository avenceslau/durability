import { defineCause } from '../shared/errors.js';

/**
 * Error recorded when a handler attempt exceeds its configured timeout.
 *
 * Durability creates this error and aborts the attempt's signal; consumers do
 * not need to throw it themselves. Timeout failures follow the normal retry
 * policy and are exposed by `getResult` if they become terminal.
 */
export class DurableAttemptTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Durable operation "${operation}" timed out after ${timeoutMs}ms`);
    this.name = 'DurableAttemptTimeoutError';
  }
}

/** Error persisted when a successful result cannot be JSON-serialized. */
export class DurableResultSerializationError extends Error {
  constructor(operation: string, cause?: unknown) {
    super(
      `Result for durable operation "${operation}" is not JSON-serializable`
    );
    this.name = 'DurableResultSerializationError';

    defineCause(this, cause);
  }
}

/**
 * Error thrown when an idempotency key is reused for another operation.
 *
 * A call ID permanently identifies its original operation so `getResult` cannot
 * return a value with the wrong inferred type.
 */
export class DuplicateDurableCallError extends Error {
  constructor(
    id: string,
    existingOperation: string,
    requestedOperation: string
  ) {
    super(
      `Durable call "${id}" already belongs to operation "${existingOperation}", not "${requestedOperation}"`
    );
    this.name = 'DuplicateDurableCallError';
  }
}

/** Thrown when an idempotency key is reused for the same operation with a different payload. */
export class DuplicateDurablePayloadError extends Error {
  constructor(id: string, operation: string) {
    super(
      `Durable call "${id}" for operation "${operation}" was registered with a different payload`
    );
    this.name = 'DuplicateDurablePayloadError';
  }
}
