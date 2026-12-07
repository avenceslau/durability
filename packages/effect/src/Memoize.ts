import type { DurableMemoize } from 'durability';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { DurabilityError } from './DurabilityError.js';

/**
 * Effectful durable memoization for one operation or alarm occurrence.
 *
 * Persists JSON-serializable successes across retries of the same operation or
 * alarm occurrence. Failures, defects, and interruptions are restored with
 * their original `Cause` and are never persisted.
 */
export type EffectDurableMemoize = <A, E, R>(
  key: string,
  effect: Effect.Effect<A, E, R>
) => Effect.Effect<A, E | DurabilityError, R>;

class MemoCauseCarrier<E> {
  constructor(readonly cause: Cause.Cause<E>) {}
}

/**
 * Wraps Durability's Promise-based `memoize` into an Effect-native helper that
 * captures the call-site `Context` and preserves typed errors, defects, and
 * fiber interruption cleanly.
 */
export const wrapMemoize =
  (raw: DurableMemoize): EffectDurableMemoize =>
  <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | DurabilityError, R> =>
    Effect.context<R>().pipe(
      Effect.flatMap((services) =>
        Effect.callback<A, E | DurabilityError>((resume) => {
          let fiber: Fiber.Fiber<A, E> | undefined;
          let cancelled = false;

          const memoPromise = raw<A>(
            key,
            () =>
              new Promise<A>((resolve, reject) => {
                if (cancelled) {
                  reject(new MemoCauseCarrier(Cause.interrupt()));

                  return;
                }

                const running = Effect.runForkWith(services)(effect);
                fiber = running;

                running.addObserver((exit) => {
                  if (Exit.isSuccess(exit)) {
                    resolve(exit.value);

                    return;
                  }

                  reject(new MemoCauseCarrier(exit.cause));
                });
              })
          );

          void memoPromise.then(
            (value) => resume(Effect.succeed(value)),
            (cause: unknown) => {
              if (cause instanceof MemoCauseCarrier) {
                // SAFETY: only this call constructs a MemoCauseCarrier, holding
                // the `Cause<E>` produced by `effect`.
                return resume(Effect.failCause(cause.cause as Cause.Cause<E>));
              }

              return resume(
                Effect.fail(new DurabilityError({ method: 'memoize', cause }))
              );
            }
          );

          return Effect.gen(function* () {
            cancelled = true;

            if (fiber !== undefined) {
              yield* Fiber.interrupt(fiber);
            }

            yield* Effect.promise(() => memoPromise.catch(() => undefined));
          });
        })
      )
    );
