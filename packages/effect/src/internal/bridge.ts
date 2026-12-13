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
import {
  fromDurabilityCause,
  type DurabilityError,
  type DurabilityErrorClassifier,
} from '../DurabilityError.js';

/** Widest Effect type used only in generic handler-map constraints. */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyEffect = Effect.Effect<any, any, any>;

/** Timestamp accepted by Effect alarm scheduling and purge methods. */
export type TimestampInput = number | Date | DateTime.DateTime;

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
  evaluate: () => Promise<A>,
  classify?: DurabilityErrorClassifier
): Effect.Effect<A, DurabilityError> =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => fromDurabilityCause(method, cause, classify),
  });

export const tryDurabilitySync = <A>(
  method: string,
  evaluate: () => A,
  classify?: DurabilityErrorClassifier
): Effect.Effect<A, DurabilityError> =>
  Effect.try({
    try: evaluate,
    catch: (cause) => fromDurabilityCause(method, cause, classify),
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

const maxSafeMillisBigInt = BigInt(Number.MAX_SAFE_INTEGER);

export const toDelayMillis = (input: Duration.Input): number => {
  if (Predicate.isNumber(input)) {
    if (!Number.isSafeInteger(input) || input < 0) {
      throw new RangeError('Delay must be a non-negative safe integer');
    }

    return input;
  }

  const duration = Duration.fromInput(input);

  if (Option.isNone(duration)) {
    throw new RangeError('Delay must be a valid non-negative duration');
  }

  const nanos = Duration.toNanos(duration.value);

  if (Option.isNone(nanos) || nanos.value < 0n) {
    throw new RangeError('Delay must be a non-negative finite duration');
  }

  const ms = (nanos.value + 999_999n) / 1_000_000n;

  if (ms > maxSafeMillisBigInt) {
    throw new RangeError('Delay must be a non-negative safe integer');
  }

  return Number(ms);
};

export const isReadonlyArray = <Item>(
  value: Item | ReadonlyArray<Item>
): value is ReadonlyArray<Item> => Array.isArray(value);

/** Brand carried by registered `@durability/effect` facades. */
export const rawHandleBrand: unique symbol = Symbol(
  '@durability/effect/rawHandle'
);

const rawHandles = new WeakMap<object, object>();

export const registerRawHandle = <Facade extends object, Raw extends object>(
  facade: Facade,
  raw: Raw
): void => {
  rawHandles.set(facade, raw);

  Object.defineProperty(facade, rawHandleBrand, {
    value: raw,
    enumerable: true,
  });
};

export const unwrapRawHandle = <Value extends object>(
  value: Value
): object | undefined => {
  const registered = rawHandles.get(value);

  if (registered !== undefined) {
    return registered;
  }

  if (Object.getOwnPropertySymbols(value).includes(rawHandleBrand)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, rawHandleBrand);

    if (descriptor !== undefined && Predicate.isObject(descriptor.value)) {
      return descriptor.value;
    }
  }

  return undefined;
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
  const name =
    readNonEmptyString(cause, '_tag') ?? readNonEmptyString(cause, 'name');

  const message = readNonEmptyString(cause, 'message') ?? name ?? '';
  const nonRetryable = new NonRetryableError(message);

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
    const tag = readNonEmptyString(cause, '_tag');

    if (
      mapRetryControl &&
      (tag === 'RetryAfterError' || cause.name === 'RetryAfterError')
    ) {
      const retryAfterMs = readNonNegativeRetryAfterMs(cause);

      if (retryAfterMs !== undefined) {
        const retryAfter = new RetryAfterError(
          cause.message.length > 0 ? cause.message : 'RetryAfterError',
          retryAfterMs
        );

        Object.defineProperty(retryAfter, 'cause', { value: cause });

        throw retryAfter;
      }
    }

    if (
      mapRetryControl &&
      (tag === 'NonRetryableError' || cause.name === 'NonRetryableError')
    ) {
      throw toNonRetryable(cause);
    }

    if (
      tag !== undefined &&
      (cause.name !== tag || cause.message.length === 0)
    ) {
      const wrapped = new Error(cause.message.length > 0 ? cause.message : tag);
      wrapped.name = tag;
      Object.defineProperty(wrapped, 'cause', { value: cause });

      throw wrapped;
    }

    throw cause;
  }

  if (Predicate.isObject(cause)) {
    const name =
      readNonEmptyString(cause, '_tag') ?? readNonEmptyString(cause, 'name');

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

const maxSetTimeoutMs = 2 ** 31 - 1;

const scheduleAbort = (
  controller: AbortController,
  remainingMs: number,
  kind: AttemptInfo['kind'],
  originalTimeoutMs: number
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = remainingMs;

  const arm = (): void => {
    const step = Math.min(remaining, maxSetTimeoutMs);
    remaining -= step;

    timer = setTimeout(() => {
      if (remaining > 0) {
        arm();

        return;
      }

      controller.abort(
        new Error(`Durability ${kind} timed out after ${originalTimeoutMs}ms`)
      );
    }, step);
  };

  arm();

  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
};

/**
 * Executes an upstream Promise-only callback with a chunked `AbortController`
 * timer firing 1 ms after `timeoutMs` so upstream's own timeout error wins the
 * race while the orphaned Effect fiber and its `Scope` are interrupted promptly.
 */
export const executeBoundedAttempt = <A, E, R>(
  runner: AttemptRunnerService,
  context: Context.Context<AttemptServices<R>>,
  info: AttemptInfo,
  attributes: Record<string, string | number>,
  effect: Effect.Effect<A, E, R>,
  timeoutMs: number
): Promise<A> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return executeAttempt(runner, context, info, attributes, effect);
  }

  const controller = new AbortController();

  const cancelTimer = scheduleAbort(
    controller,
    Math.ceil(timeoutMs) + 1,
    info.kind,
    timeoutMs
  );

  try {
    return executeAttempt(
      runner,
      context,
      info,
      attributes,
      effect,
      controller.signal
    ).finally(cancelTimer);
  } catch (err) {
    cancelTimer();
    throw err;
  }
};
