import { FanoutEnqueueError } from './errors.js';
import { isNonEmptyString } from '../shared/predicates.js';
import { serialize } from '../shared/serialization.js';
import type {
  FanoutInput,
  FanoutTarget,
  FanoutEnqueueOptions,
} from './types.js';

export function prepareRegistration<Body>(
  messages: FanoutInput<Body> | FanoutInput<Body>[],
  options: FanoutEnqueueOptions,
  configured: ReadonlyMap<string, FanoutTarget<Body>>
) {
  const targets = [...(options.targets ?? configured.keys())].sort();

  if (
    targets.length === 0 ||
    new Set(targets).size !== targets.length ||
    targets.some((id) => !configured.has(id))
  ) {
    throw new FanoutEnqueueError(
      'Enqueue targets must be distinct configured target IDs'
    );
  }

  const entries = (Array.isArray(messages) ? messages : [messages]).map(
    (message) => {
      const id = message.id ?? crypto.randomUUID();
      const key = message.deduplicationKey ?? id;

      if (!isNonEmptyString(id) || !isNonEmptyString(key)) {
        throw new FanoutEnqueueError(
          'Message IDs and deduplication keys must be non-empty strings'
        );
      }

      return { key, id, payload: serialize(message.body) };
    }
  );

  return { entries, targets };
}

export type Registration = ReturnType<typeof prepareRegistration>;

// Rounding up to a shared boundary makes every message in the window due together.
export function firstAttemptAt(
  createdAt: number,
  batchDelayMs: number
): number {
  if (batchDelayMs === 0) {
    return createdAt;
  }

  return Math.ceil(createdAt / batchDelayMs) * batchDelayMs;
}
