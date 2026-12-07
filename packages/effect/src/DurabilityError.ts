import { NonRetryableError } from 'durability';
import { Predicate, Schema } from 'effect';

const isNonRetryableCause = (cause: unknown): boolean => {
  if (cause instanceof NonRetryableError) {
    return true;
  }

  if (
    Predicate.isObject(cause) &&
    Predicate.hasProperty(cause, 'isRetryable')
  ) {
    return cause.isRetryable === false;
  }

  return false;
};

const safeString = (cause: unknown): string => {
  try {
    return String(cause);
  } catch {
    return 'Unknown thrown value';
  }
};

/**
 * Failure raised when a Durability API call rejects or throws synchronously.
 *
 * Inspect `cause` with `instanceof` to narrow on upstream `durability` error
 * classes such as `DuplicateDurableCallError` or `DurableMemoLimitError`.
 */
export class DurabilityError extends Schema.TaggedError<DurabilityError>(
  '@durability/effect/DurabilityError'
)('DurabilityError', {
  method: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const detail =
      this.cause instanceof Error ? this.cause.message : safeString(this.cause);

    return `Durability ${this.method} failed: ${detail}`;
  }

  get isRetryable(): boolean {
    return !isNonRetryableCause(this.cause);
  }
}
