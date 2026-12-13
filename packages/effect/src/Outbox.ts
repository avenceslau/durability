import {
  DurabilityOutbox,
  type DurabilityOutboxConfig,
  type DurabilityOutboxEvent,
  type OutboxEntry,
} from 'durability/experimental';
import { Effect } from 'effect';
import type { Duration } from 'effect';
import { AttemptRunner } from './AttemptRunner.js';
import type { DurabilityError } from './DurabilityError.js';
import { Scheduler } from './Scheduler.js';
import {
  executeAttempt,
  executeBoundedAttempt,
  registerRawHandle,
  stripTransientContext,
  toDelayMillis,
  tryDurabilityPromise,
  tryDurabilitySync,
  type AttemptServices,
} from './internal/bridge.js';

export type { DurabilityOutboxEvent };

/** One newest staged entry handed to an Effect outbox `publish` callback. */
export interface EffectOutboxEntry<Value> {
  readonly key: string;
  readonly version: number;
  readonly value: Value;
  readonly attempt: number;
  readonly stagedAt: number;
  /**
   * Keeps this entry pending instead of acknowledging it when `publish`
   * succeeds. Only callable while `publish` is running.
   */
  readonly retry: (
    delay?: Duration.Input
  ) => Effect.Effect<void, DurabilityError>;
}

/** Phantom type marker allowing `Outbox.make` to fix `Value` while inferring services. */
export interface OutboxValue<Value> {
  readonly _value?: Value;
}

/** Declares the staged value type for `Outbox.make` without disabling service inference. */
export const value = <Value>(): OutboxValue<Value> => ({});

/** Configuration for `Outbox.make`. */
export type OutboxConfig<
  Value,
  PE = never,
  PR = never,
  LE = never,
  LR = never,
> = Omit<
  Extract<DurabilityOutboxConfig<Value>, { scheduler: unknown }>,
  'scheduler' | 'context' | 'publish' | 'onLifecycleEvent'
> & {
  /** Optional phantom value marker created with `Outbox.value<MyValue>()`. */
  readonly value?: OutboxValue<Value> | undefined;
  /**
   * Publishes a batch of the newest pending versions as an Effect. Succeeding
   * acknowledges every entry not marked with `retry()`; failing retries the
   * whole batch.
   */
  readonly publish: (
    entries: ReadonlyArray<EffectOutboxEntry<Value>>
  ) => Effect.Effect<void, PE, PR>;
  /** Receives best-effort, non-durable lifecycle metrics events as an Effect. */
  readonly onLifecycleEvent?:
    | ((event: DurabilityOutboxEvent) => Effect.Effect<void, LE, LR>)
    | undefined;
};

/** Effect facade over `DurabilityOutbox`. */
export interface EffectOutbox<Value = unknown> {
  /** Underlying `DurabilityOutbox` instance for migrations or interop. */
  readonly raw: DurabilityOutbox<Value>;
  /** Runs due work across the shared scheduler. */
  readonly alarm: (
    info?: AlarmInvocationInfo
  ) => Effect.Effect<void, DurabilityError>;
  /** Stages the newest value for `key` and returns its monotonic version. */
  readonly stage: (
    key: string,
    value: Value
  ) => Effect.Effect<number, DurabilityError>;
}

const wrapOutboxEntry = <Value>(
  channel: string,
  entry: OutboxEntry<Value>
): EffectOutboxEntry<Value> => ({
  key: entry.key,
  version: entry.version,
  value: entry.value,
  attempt: entry.attempt,
  stagedAt: entry.stagedAt,
  retry: (delay?: Duration.Input) =>
    tryDurabilitySync(`outbox.${channel}.retry`, () => {
      if (delay === undefined) {
        entry.retry();
      } else {
        entry.retry(toDelayMillis(delay));
      }
    }),
});

/**
 * Creates an Effect-wrapped `DurabilityOutbox` attached to the `Scheduler`
 * service in context.
 */
export const make = <Value, PE = never, PR = never, LE = never, LR = never>(
  config: OutboxConfig<Value, PE, PR, LE, LR>
): Effect.Effect<
  EffectOutbox<Value>,
  never,
  Scheduler | AttemptServices<PR | LR>
> =>
  Effect.gen(function* () {
    type CapturedServices = AttemptServices<PR | LR>;

    const scheduler = yield* Scheduler;
    const runner = yield* AttemptRunner;

    const captured = stripTransientContext(
      yield* Effect.context<CapturedServices>()
    );

    const { value: _value, publish, onLifecycleEvent, ...rest } = config;
    const channel = rest.channel ?? 'default';
    const timeoutMs = rest.attemptTimeoutMs ?? 60_000;

    const outboxConfig: DurabilityOutboxConfig<Value> = {
      ...rest,
      scheduler: scheduler.raw,
      publish: (entries) => {
        const wrapped = entries.map((entry) => wrapOutboxEntry(channel, entry));

        return executeBoundedAttempt(
          runner,
          captured,
          { kind: 'outbox', name: channel },
          {
            'durability.entity': 'outbox_entry',
            'durability.name': channel,
            'durability.batch_size': entries.length,
          },
          Effect.suspend(() => publish(wrapped)),
          timeoutMs
        );
      },
    };

    if (onLifecycleEvent !== undefined) {
      outboxConfig.onLifecycleEvent = (event) =>
        executeAttempt(
          runner,
          captured,
          { kind: 'lifecycle', name: 'outbox' },
          {
            'durability.entity': event.entityKind,
            'durability.lifecycle': event.type,
          },
          Effect.suspend(() =>
            // SAFETY: `DurabilityOutbox` emits only outbox_entry lifecycle
            // events matching `DurabilityOutboxEvent`.
            onLifecycleEvent(event as DurabilityOutboxEvent)
          )
        );
    }

    const raw = new DurabilityOutbox<Value>(outboxConfig);

    const handle: EffectOutbox<Value> = {
      raw,
      alarm: (info?: AlarmInvocationInfo) =>
        tryDurabilityPromise('outbox.alarm', () => raw.alarm(info)),
      stage: (key, staged) =>
        tryDurabilityPromise('outbox.stage', () => raw.stage(key, staged)),
    };

    registerRawHandle(handle, raw);

    return handle;
  });
