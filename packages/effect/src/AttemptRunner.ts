import { Context, Effect } from 'effect';
import type { Exit } from 'effect';

/** The Durability callback boundary that started an Effect execution. */
export type AttemptKind =
  | 'operation'
  | 'alarm'
  | 'alarm_retry'
  | 'socket'
  | 'socket_metadata'
  | 'fanout'
  | 'fanout_storage'
  | 'fanout_dlq'
  | 'log_cold'
  | 'log_poison'
  | 'outbox'
  | 'topology_publish'
  | 'topology_deliver'
  | 'topology_client'
  | 'schedule_run'
  | 'schedule_outcome'
  | 'semaphore'
  | 'semaphore_queue'
  | 'tracker'
  | 'lifecycle';

/** Metadata describing one Durability callback invocation. */
export interface AttemptInfo {
  readonly kind: AttemptKind;
  readonly name: string;
  readonly id?: string | undefined;
  readonly attempt?: number | undefined;
}

/** Options forwarded to the Effect runtime when executing a Durability callback. */
export interface AttemptRunOptions {
  readonly signal?: AbortSignal | undefined;
}

/**
 * Execution boundary for Durability callbacks. Provide a custom implementation
 * in the constructing layer to wrap each attempt in per-invocation scopes (for
 * example Sentry isolation scopes, custom request context, or flushing hooks).
 */
export interface AttemptRunnerService {
  readonly run: <A, E, R>(
    info: AttemptInfo,
    effect: Effect.Effect<A, E, R>,
    context: Context.Context<R>,
    options?: AttemptRunOptions
  ) => Promise<Exit.Exit<A, E>>;
}

/**
 * Reference holding the runner used to execute Durability callbacks. Defaults
 * to `Effect.runPromiseExitWith(context)(effect, options)`.
 */
export const AttemptRunner = Context.Reference<AttemptRunnerService>(
  '@durability/effect/AttemptRunner',
  {
    defaultValue: (): AttemptRunnerService => ({
      run: (_info, effect, context, options) =>
        Effect.runPromiseExitWith(context)(effect, options),
    }),
  }
);
