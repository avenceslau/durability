import type { TransformStub } from '@durability/transforms';
import { RoutingLoad } from 'durability';
import {
  DurabilityRouting,
  type DurabilityRoutingConfig,
  type EnqueueResult,
  type LoadSnapshot,
  type ProcessingLoad,
  type RoutingAddress,
  type RoutingSession,
  type RoutingTarget,
  type Sharding,
} from 'durability/routing';
import type { Effect } from 'effect';
import type { DurabilityError } from './DurabilityError.js';
import { registerRawHandle, tryDurabilityPromise } from './internal/bridge.js';

export { RoutingLoad };

export type {
  DurabilityRoutingConfig,
  EnqueueResult,
  LoadSnapshot,
  ProcessingLoad,
  RoutingAddress,
  RoutingSession,
  RoutingTarget,
  Sharding,
};

declare const routingValue: unique symbol;

/** `with`'s transform checks do not read `Input`, `Value`, or `Context`; `RoutingValue` only marks `push`'s result. */
type RoutingValue = typeof routingValue;

type RoutingStub = TransformStub<RoutingSession<never, RoutingValue>>;

declare const routingStubWith: RoutingStub['with'];

type RoutingStubWithArgs<TTransform> = Parameters<
  typeof routingStubWith<TTransform>
>;

type RoutingStubWithOptions<TTransform> =
  RoutingStubWithArgs<TTransform> extends [unknown, ...infer Options]
    ? Options
    : never;

type RequireRoutingResult<TTransform> =
  ReturnType<typeof routingStubWith<TTransform>> extends RoutingStub
    ? unknown
    : { readonly routingClientTransformMustKeepResultTypes: never };

/** Effect facade over a `DurabilityRouting` client session. */
export interface EffectRoutingClient<Input, Value, Context = unknown> {
  /**
   * Underlying `TransformStub<RoutingSession>` for transforms that change the
   * result type or direct Promise interop.
   */
  readonly raw: TransformStub<RoutingSession<Input, Value, Context>>;
  /**
   * Pushes `input` to a routed shard. `EnqueueResult` stays in the success
   * channel so definite rejections carrying `load` stay distinct from transport
   * or routing failures.
   */
  readonly push: (
    input: Input,
    context?: Context
  ) => Effect.Effect<EnqueueResult<Value>, DurabilityError>;
  /**
   * Returns a new client with a caller transform from `@durability/transforms`
   * appended, for example `client.with(timeout, 5_000)`.
   */
  readonly with: <TTransform>(
    transform: TTransform &
      RoutingStubWithArgs<TTransform>[0] &
      RequireRoutingResult<TTransform>,
    ...options: RoutingStubWithOptions<TTransform>
  ) => EffectRoutingClient<Input, Value, Context>;
}

/** Wraps an existing `TransformStub<RoutingSession>` as an Effect client. */
export const fromStub = <Input, Value, Context = unknown>(
  raw: TransformStub<RoutingSession<Input, Value, Context>>
): EffectRoutingClient<Input, Value, Context> => {
  const handle: EffectRoutingClient<Input, Value, Context> = {
    raw,
    push: (input, context) =>
      tryDurabilityPromise('routing.push', () => raw.push(input, context)),
    with: (transform, ...options) => {
      // SAFETY: `EffectRoutingClient.with` accepts exactly `raw.with`'s
      // arguments for `TTransform`, and `RequireRoutingResult` admits only
      // transforms whose stub keeps `RoutingSession`'s result types.
      const withTransform = raw.with as (
        ...args: readonly unknown[]
      ) => TransformStub<RoutingSession<Input, Value, Context>>;

      return fromStub(withTransform(transform, ...options));
    },
  };

  registerRawHandle(handle, raw);

  return handle;
};

/**
 * Creates a persistent Effect routing client for an application-owned Durable
 * Object class. Reuse one instance across pushes so load observations carry
 * forward across calls.
 */
export const client = <
  Target extends Rpc.DurableObjectBranded,
  Input,
  Value,
  Context = unknown,
>(
  config: DurabilityRoutingConfig<Target, Input, Value, Context>
): EffectRoutingClient<Input, Value, Context> =>
  fromStub(DurabilityRouting.client(config));
