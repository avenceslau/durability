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

/** Effect facade over a `DurabilityRouting` client session. */
export interface EffectRoutingClient<Input, Value, Context = unknown> {
  /**
   * Underlying `TransformStub<RoutingSession>` for attaching caller transforms
   * via `raw.with(...)` or direct Promise interop.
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
}

/**
 * Wraps an existing `TransformStub<RoutingSession>` (for example after
 * attaching caller transforms with `client.raw.with(...)`) as an Effect client.
 */
export const fromStub = <Input, Value, Context = unknown>(
  raw: TransformStub<RoutingSession<Input, Value, Context>>
): EffectRoutingClient<Input, Value, Context> => {
  const handle: EffectRoutingClient<Input, Value, Context> = {
    raw,
    push: (input, context) =>
      tryDurabilityPromise('routing.push', () => raw.push(input, context)),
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
