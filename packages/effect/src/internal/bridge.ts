import { NonRetryableError, RetryAfterError } from 'durability';
import {
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Option,
  Predicate,
  Scope,
  Tracer,
} from 'effect';
import type { AttemptInfo, AttemptRunnerService } from '../AttemptRunner.js';
import { DurabilityError } from '../DurabilityError.js';

/** Widest Effect type used only in generic handler-map constraints. */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyEffect = Effect.Effect<any, any, any>;

/** Timestamp accepted by Effect alarm scheduling and purge methods. */
export type TimestampInput = number | Date | DateTime.Utc;

const alwaysReservedNames = new Set([
  'raw',
  'then',
  'constructor',
  'prototype',
  '__proto__',
]);

/**
 * Validates that handler or event names do not collide with facade properties
 * or Thenable resolution (`then`) before constructing an upstream helper.
 */
export const assertAllowedNames = (
  owner: string,
  names: readonly string[],
  reserved: ReadonlySet<string>
): void => {
  for (const name of names) {
    if (alwaysReservedNames.has(name) || reserved.has(name)) {
      throw new Error(`"${name}" is reserved by ${owner}`);
    }
  }
};

export const tryDurabilityPromise = <A>(
  method: string,
  evaluate: () => Promise<A>
): Effect.Effect<A, DurabilityError> =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => new DurabilityError({ method, cause }),
  });

export const tryDurabilitySync = <A>(
  method: string,
  evaluate: () => A
): Effect.Effect<A, DurabilityError> =>
  Effect.try({
    try: evaluate,
    catch: (cause) => new DurabilityError({ method, cause }),
  });

export const toEpochMillis = (time: TimestampInput): number => {
  if (DateTime.isDateTime(time)) {
    return DateTime.toEpochMillis(time);
  }

  if (time instanceof Date) {
    return time.getTime();
  }

  return time;
};

export const toPeriodMillis = (input: Duration.Input): number => {
  if (Predicate.isNumber(input)) {
    if (!Number.isFinite(input) || input <= 0) {
      throw new RangeError('every() periods must be positive numbers');
    }

    return input;
  }

  const duration = Duration.fromInput(input);

  if (Option.isNone(duration)) {
    throw new RangeError('every() periods must be valid positive durations');
  }

  const ms = Duration.toMillis(duration.value);

  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError('every() periods must be positive durations');
  }

  return ms;
};

/**
 * Strips fiber-scoped services that must not leak from layer construction into
 * later Durability callbacks.
 */
export const stripTransientContext = <R>(
  context: Context.Context<R>
): Context.Context<R> =>
  // SAFETY: `Scope` and `ParentSpan` are omitted at runtime so construction-time
  // fiber state never leaks into later attempts; callers exclude both from `R`
  // because `executeAttempt` provides a fresh `Scope` and root `ParentSpan`.
  Context.omit(Scope.Scope, Tracer.ParentSpan)(context) as Context.Context<R>;

const throwAbortError = (signal: AbortSignal): never => {
  throw signal.reason !== undefined
    ? signal.reason
    : new Error('Attempt aborted');
};

const readNonEmptyString = (
  cause: unknown,
  key: 'name' | 'message' | '_tag'
): string | undefined => {
  if (!Predicate.isObject(cause) || !Predicate.hasProperty(cause, key)) {
    return undefined;
  }

  const field = cause[key];

  return Predicate.isString(field) && field.length > 0 ? field : undefined;
};

const safeString = (cause: unknown): string => {
  try {
    return String(cause);
  } catch {
    return 'Unknown thrown value';
  }
};

const readNonNegativeRetryAfterMs = (cause: unknown): number | undefined => {
  if (
    !Predicate.isObject(cause) ||
    !Predicate.hasProperty(cause, 'retryAfterMs')
  ) {
    return undefined;
  }

  const value = cause.retryAfterMs;

  return Predicate.isNumber(value) && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
};

const toNonRetryable = (cause: unknown): NonRetryableError => {
  const message = readNonEmptyString(cause, 'message') ?? '';
  const nonRetryable = new NonRetryableError(message);

  const name =
    readNonEmptyString(cause, 'name') ?? readNonEmptyString(cause, '_tag');

  if (name !== undefined) {
    nonRetryable.name = name;
  }

  Object.defineProperty(nonRetryable, 'cause', { value: cause });

  return nonRetryable;
};

const throwNormalizedFailure = (
  cause: unknown,
  mapRetryControl: boolean
): never => {
  if (cause instanceof NonRetryableError || cause instanceof RetryAfterError) {
    throw cause;
  }

  if (
    mapRetryControl &&
    Predicate.isObject(cause) &&
    Predicate.hasProperty(cause, 'isRetryable') &&
    cause.isRetryable === false
  ) {
    throw toNonRetryable(cause);
  }

  if (cause instanceof Error) {
    throw cause;
  }

  if (Predicate.isObject(cause)) {
    const name =
      readNonEmptyString(cause, 'name') ?? readNonEmptyString(cause, '_tag');

    if (mapRetryControl && name === 'RetryAfterError') {
      const retryAfterMs = readNonNegativeRetryAfterMs(cause);

      if (retryAfterMs !== undefined) {
        const message = readNonEmptyString(cause, 'message') ?? '';
        const retryAfter = new RetryAfterError(message, retryAfterMs);
        Object.defineProperty(retryAfter, 'cause', { value: cause });

        throw retryAfter;
      }
    }

    if (mapRetryControl && name === 'NonRetryableError') {
      throw toNonRetryable(cause);
    }

    const message = readNonEmptyString(cause, 'message') ?? safeString(cause);
    const wrapped = new Error(message);

    if (name !== undefined) {
      wrapped.name = name;
    }

    Object.defineProperty(wrapped, 'cause', { value: cause });

    throw wrapped;
  }

  throw cause;
};

const throwCause = <E>(
  cause: Cause.Cause<E>,
  signal: AbortSignal | undefined,
  mapRetryControl: boolean
): never => {
  if (signal?.aborted && Cause.hasInterrupts(cause)) {
    return throwAbortError(signal);
  }

  if (Cause.hasInterruptsOnly(cause)) {
    throw new Error('Attempt interrupted');
  }

  const error = Cause.findErrorOption(cause);

  if (Option.isSome(error)) {
    return throwNormalizedFailure(error.value, mapRetryControl);
  }

  return throwNormalizedFailure(Cause.squash(cause), mapRetryControl);
};

/** Services captured at helper construction after removing per-attempt `Scope` and `ParentSpan`. */
export type AttemptServices<R> = Exclude<
  Exclude<R, Scope.Scope>,
  Tracer.ParentSpan
>;

/**
 * Executes one Durability callback as an Effect in a fresh `Scope` and root
 * tracing span, bridging `AbortSignal` to fiber interruption and translating
 * `Exit` back to Durability's Promise/error contract.
 */
export const executeAttempt = <A, E, R>(
  runner: AttemptRunnerService,
  context: Context.Context<AttemptServices<R>>,
  info: AttemptInfo,
  attributes: Record<string, string | number>,
  effect: Effect.Effect<A, E, R>,
  signal?: AbortSignal
): Promise<A> => {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason !== undefined ? signal.reason : new Error('Attempt aborted')
    );
  }

  const guarded =
    signal === undefined
      ? effect
      : Effect.suspend(() => (signal.aborted ? Effect.interrupt : effect));

  const scoped: Effect.Effect<A, E, Exclude<R, Scope.Scope>> = Effect.scoped(
    guarded
  );

  const spanned: Effect.Effect<A, E, AttemptServices<R>> = Effect.withSpan(
    `durability.${info.kind}.${info.name}`,
    {
      root: true,
      attributes,
    }
  )(scoped);

  const mapRetryControl = info.kind === 'operation' || info.kind === 'alarm';

  return runner
    .run(info, spanned, context, signal === undefined ? undefined : { signal })
    .then((exit) => {
      if (Exit.isSuccess(exit)) {
        return exit.value;
      }

      return throwCause(exit.cause, signal, mapRetryControl);
    });
};
