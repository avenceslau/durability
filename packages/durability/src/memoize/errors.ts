import { defineCause, NonRetryableError } from '../shared/errors.js';

/**
 * Error persisted when a memoized result cannot be JSON-serialized. It is
 * terminal because every retry would fail the same way.
 */
export class DurableMemoSerializationError extends NonRetryableError {
  constructor(key: string, cause?: unknown) {
    super(
      `Memoized result for key ${JSON.stringify(key)} is not JSON-serializable`
    );
    this.name = 'DurableMemoSerializationError';

    defineCause(this, cause);
  }
}

/**
 * Error persisted when work memoizes more keys, or a larger result, than the
 * limits allow. It is terminal because every retry would fail the same way.
 */
export class DurableMemoLimitError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'DurableMemoLimitError';
  }
}
