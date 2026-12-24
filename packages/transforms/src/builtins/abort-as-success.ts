import { Result } from 'better-result';
import { defineTransform, type EmptyTransformContext } from '../define.ts';
import { isObject } from '../predicates.ts';

/**
 * Converts Cloudflare Durable Object reset errors into successful undefined
 * Better Results while preserving ordinary errors.
 *
 * Use this only when a reset is an expected success condition for the method.
 */
export const abortAsSuccess = Object.assign(
  defineTransform<object, EmptyTransformContext>().caller(
    (_options: void) =>
      async ({ next }) => {
        try {
          return Result.ok(await next());
        } catch (error) {
          if (
            isObject(error) &&
            'durableObjectReset' in error &&
            error.durableObjectReset === true
          ) {
            return Result.ok(undefined);
          }

          throw error;
        }
      }
  ),
  { callerResult: 'abort-as-success' as const }
);
