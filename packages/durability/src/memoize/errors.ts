import { defineCause, NonRetryableError } from '../shared/errors.js';

export class DurableMemoSerializationError extends NonRetryableError {
  constructor(key: string, cause?: unknown) {
    super(
      `Memoized result for key ${JSON.stringify(key)} is not JSON-serializable`
    );
    this.name = 'DurableMemoSerializationError';

    defineCause(this, cause);
  }
}

export class DurableMemoLimitError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'DurableMemoLimitError';
  }
}
