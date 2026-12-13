import {
  DuplicateDurableCallError,
  DuplicateDurablePayloadError,
  DurableMemoLimitError,
  DurableMemoSerializationError,
  FanoutEnqueueError,
  FanoutSettlementError,
  LogAppendError,
  LogLeaseError,
  LogTruncatedError,
  NonRetryableError,
  RoutingError,
} from 'durability';
import { Predicate, Schema } from 'effect';

/** An idempotency key was reused for a different operation. */
export class DuplicateCallReason extends Schema.TaggedError<DuplicateCallReason>(
  '@durability/effect/DurabilityError/DuplicateCall'
)('DuplicateCall', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** An idempotency key was reused for the same operation with a different payload. */
export class DuplicatePayloadReason extends Schema.TaggedError<DuplicatePayloadReason>(
  '@durability/effect/DurabilityError/DuplicatePayload'
)('DuplicatePayload', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** Work memoized more keys, or a larger result, than the limits allow. */
export class MemoLimitReason extends Schema.TaggedError<MemoLimitReason>(
  '@durability/effect/DurabilityError/MemoLimit'
)('MemoLimit', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A memoized result is not JSON-serializable. */
export class MemoSerializationReason extends Schema.TaggedError<MemoSerializationReason>(
  '@durability/effect/DurabilityError/MemoSerialization'
)('MemoSerialization', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A log call was rejected before it changed state, such as an empty append or an invalid offset. */
export class LogAppendReason extends Schema.TaggedError<LogAppendReason>(
  '@durability/effect/DurabilityError/LogAppend'
)('LogAppend', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A log read started below the retained window. */
export class LogTruncatedReason extends Schema.TaggedError<LogTruncatedReason>(
  '@durability/effect/DurabilityError/LogTruncated'
)('LogTruncated', {
  requestedOffset: Schema.Finite,
  oldestOffset: Schema.Finite,
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A log lease being settled is no longer held. */
export class LogLeaseReason extends Schema.TaggedError<LogLeaseReason>(
  '@durability/effect/DurabilityError/LogLease'
)('LogLease', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A fanout batch was rejected before it was durably accepted. */
export class FanoutEnqueueReason extends Schema.TaggedError<FanoutEnqueueReason>(
  '@durability/effect/DurabilityError/FanoutEnqueue'
)('FanoutEnqueue', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A fanout delivery was settled twice or through a stale stub. */
export class FanoutSettlementReason extends Schema.TaggedError<FanoutSettlementReason>(
  '@durability/effect/DurabilityError/FanoutSettlement'
)('FanoutSettlement', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A topology change or configuration was rejected. */
export class TopologyInvalidReason extends Schema.TaggedError<TopologyInvalidReason>(
  '@durability/effect/DurabilityError/TopologyInvalid'
)('TopologyInvalid', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** The published topology snapshot was unusable and no fallback produced one. */
export class TopologyUnavailableReason extends Schema.TaggedError<TopologyUnavailableReason>(
  '@durability/effect/DurabilityError/TopologyUnavailable'
)('TopologyUnavailable', {
  group: Schema.String,
  fallbackReason: Schema.Literals(['missing', 'invalid', 'timeout', 'error']),
  detail: Schema.String,
}) {
  get isRetryable(): boolean {
    return this.fallbackReason === 'timeout' || this.fallbackReason === 'error';
  }

  override get message(): string {
    return this.detail;
  }
}

/** A sharding function returned an invalid shard key. */
export class RoutingReason extends Schema.TaggedError<RoutingReason>(
  '@durability/effect/DurabilityError/Routing'
)('Routing', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A semaphore message was malformed or unexpected. */
export class SemaphoreProtocolReason extends Schema.TaggedError<SemaphoreProtocolReason>(
  '@durability/effect/DurabilityError/SemaphoreProtocol'
)('SemaphoreProtocol', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A failure marked terminal with `NonRetryableError` or `isRetryable: false`. */
export class NonRetryableReason extends Schema.TaggedError<NonRetryableReason>(
  '@durability/effect/DurabilityError/NonRetryable'
)('NonRetryable', {
  detail: Schema.String,
}) {
  readonly isRetryable = false;

  override get message(): string {
    return this.detail;
  }
}

/** A failure outside the known Durability error classes. */
export class UnknownDurabilityReason extends Schema.TaggedError<UnknownDurabilityReason>(
  '@durability/effect/DurabilityError/Unknown'
)('Unknown', {
  detail: Schema.String,
}) {
  readonly isRetryable = true;

  override get message(): string {
    return this.detail;
  }
}

/** Schema union of `DurabilityError` reasons. */
export const DurabilityErrorReasonSchema = Schema.Union([
  DuplicateCallReason,
  DuplicatePayloadReason,
  MemoLimitReason,
  MemoSerializationReason,
  LogAppendReason,
  LogTruncatedReason,
  LogLeaseReason,
  FanoutEnqueueReason,
  FanoutSettlementReason,
  TopologyInvalidReason,
  TopologyUnavailableReason,
  RoutingReason,
  SemaphoreProtocolReason,
  NonRetryableReason,
  UnknownDurabilityReason,
]);

/** Discriminated reason carried by `DurabilityError` for `Effect.catchReason`. */
export type DurabilityErrorReason = typeof DurabilityErrorReasonSchema.Type;

/** Maps a thrown value to a reason, or `undefined` to use the default classification. */
export type DurabilityErrorClassifier = (
  cause: unknown
) => DurabilityErrorReason | undefined;

/**
 * Failure raised when a Durability API call rejects or throws synchronously.
 *
 * Narrow specific failure modes with Effect v4 `Effect.catchReason`:
 * `Effect.catchReason('DurabilityError', 'LogTruncated', ...)`. The original
 * thrown value stays on `cause`.
 */
export class DurabilityError extends Schema.TaggedError<DurabilityError>(
  '@durability/effect/DurabilityError'
)('DurabilityError', {
  method: Schema.String,
  reason: DurabilityErrorReasonSchema,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Durability ${this.method} failed: ${this.reason.message}`;
  }

  get isRetryable(): boolean {
    return this.reason.isRetryable;
  }
}

const safeString = (cause: unknown): string => {
  try {
    return String(cause);
  } catch {
    return 'Unknown thrown value';
  }
};

const detailOf = (cause: unknown): string => {
  if (cause instanceof Error) {
    return cause.message.length > 0 ? cause.message : cause.name;
  }

  return safeString(cause);
};

const isMarkedNonRetryable = (cause: unknown): boolean => {
  if (!Predicate.isObject(cause)) {
    return false;
  }

  try {
    return (
      Predicate.hasProperty(cause, 'isRetryable') && cause.isRetryable === false
    );
  } catch {
    return false;
  }
};

const classifyDurabilityCause = (cause: unknown): DurabilityErrorReason => {
  const detail = detailOf(cause);

  if (cause instanceof DuplicateDurableCallError) {
    return new DuplicateCallReason({ detail });
  }

  if (cause instanceof DuplicateDurablePayloadError) {
    return new DuplicatePayloadReason({ detail });
  }

  if (cause instanceof DurableMemoLimitError) {
    return new MemoLimitReason({ detail });
  }

  if (cause instanceof DurableMemoSerializationError) {
    return new MemoSerializationReason({ detail });
  }

  if (cause instanceof LogAppendError) {
    return new LogAppendReason({ detail });
  }

  if (cause instanceof LogTruncatedError) {
    return new LogTruncatedReason({
      requestedOffset: cause.requestedOffset,
      oldestOffset: cause.oldestOffset,
      detail,
    });
  }

  if (cause instanceof LogLeaseError) {
    return new LogLeaseReason({ detail });
  }

  if (cause instanceof FanoutEnqueueError) {
    return new FanoutEnqueueReason({ detail });
  }

  if (cause instanceof FanoutSettlementError) {
    return new FanoutSettlementReason({ detail });
  }

  if (cause instanceof RoutingError) {
    return new RoutingReason({ detail });
  }

  if (cause instanceof NonRetryableError || isMarkedNonRetryable(cause)) {
    return new NonRetryableReason({ detail });
  }

  return new UnknownDurabilityReason({ detail });
};

/**
 * Builds a `DurabilityError` for a value thrown by a Durability API call.
 *
 * @param method Durability method name shown in the error message.
 * @param cause Thrown value kept on `DurabilityError.cause`.
 * @param classify Tried before the built-in `durability` error classes, for
 * errors from experimental subpaths.
 */
export const fromDurabilityCause = (
  method: string,
  cause: unknown,
  classify?: DurabilityErrorClassifier
): DurabilityError =>
  new DurabilityError({
    method,
    reason: classify?.(cause) ?? classifyDurabilityCause(cause),
    cause,
  });
