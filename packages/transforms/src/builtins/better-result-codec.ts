import { Err, Ok, Result, ResultDeserializationError } from 'better-result';
import {
  defineTransform,
  type EmptyTransformContext,
  type Members,
} from '../define.js';
import { isObject } from '../predicates.js';

const betterResultEnvelopeKey = '__durability_transforms_better_result_v1';

/** Caller compatibility options for {@link betterResultCodec}. */
export type BetterResultCodecOptions = {
  /** Decode unmarked responses emitted by version 0.1.0. Defaults to false. */
  acceptLegacy?: boolean;
};

/**
 * Serializes Better Result values on the callee and rehydrates them on the caller.
 *
 * New responses use a versioned envelope so ordinary domain objects with an
 * `ok` or `error` status pass through unchanged. Set `acceptLegacy` only while
 * callers still communicate with version 0.1.0 callees.
 *
 * @example
 * ```ts
 * applyTransforms(MyDurableObject, {
 *   all: [registerTransform(betterResultCodec)],
 * });
 *
 * const result = await stub.with(betterResultCodec).read();
 * ```
 */
export const betterResultCodec = Object.assign(
  defineTransform<object, EmptyTransformContext>()
    .caller((options: BetterResultCodecOptions | undefined) => {
      const acceptLegacy = options?.acceptLegacy ?? false;

      return async ({ next }) => {
        const response = await next();

        if (isObject(response)) {
          const {
            [betterResultEnvelopeKey]: envelope,
          }: Members<typeof betterResultEnvelopeKey> = response;

          if (isObject(envelope)) {
            const envelopeMembers: Members<'version' | 'result'> = envelope;

            if (envelopeMembers.version !== 1) {
              throw new TypeError('Unsupported Better Result envelope version');
            }

            const decoded = Result.deserialize(envelopeMembers.result);

            if (
              Result.isError(decoded) &&
              ResultDeserializationError.is(decoded.error)
            ) {
              throw new TypeError('Invalid Better Result envelope');
            }

            return decoded;
          }
        }

        if (acceptLegacy) {
          const legacy = Result.deserialize(response);

          if (
            !Result.isError(legacy) ||
            !ResultDeserializationError.is(legacy.error)
          ) {
            return legacy;
          }
        }

        return response;
      };
    })
    .callee((_options: void) => async ({ next }) => {
      const value = await next();

      if (!(value instanceof Ok) && !(value instanceof Err)) {
        return value;
      }

      const serialized = Result.serialize(value);

      return {
        ...serialized,
        [betterResultEnvelopeKey]: { version: 1, result: serialized },
      };
    }),
  { callerResult: 'better-result-codec' as const }
);
