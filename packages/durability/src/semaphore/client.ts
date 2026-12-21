import * as v from 'valibot';
import { SemaphoreProtocolError } from './errors.js';
import { isNonEmptyString } from '../shared/predicates.js';
import {
  permitGrantSchema,
  permitSyncResultSchema,
  type PermitGrant,
  type PermitRequest,
  type PermitSync,
  type PermitSyncResult,
  type SemaphoreRequest,
  type SemaphoreResponse,
} from './protocol.js';

export type SemaphoreAddress = {
  /** The semaphore key: the name of the Durable Object holding the limit. */
  key: string;
  locationHint?: DurableObjectLocationHint;
};

export type SemaphoreClientConfig = {
  invoke(
    address: SemaphoreAddress,
    message: SemaphoreRequest
  ): Promise<SemaphoreResponse>;
  locationHint?: (key: string) => DurableObjectLocationHint | undefined;
};

/**
 * Transport-independent protocol core. Validates responses and remembers each
 * key's `nextRequestAt` so callers can pace requests the way the holder asked.
 */
export class SemaphoreClient {
  readonly #invoke: SemaphoreClientConfig['invoke'];
  readonly #locationHint: NonNullable<
    SemaphoreClientConfig['locationHint']
  > | null;
  readonly #nextRequestAt = new Map<string, number>();

  constructor(config: SemaphoreClientConfig) {
    this.#invoke = config.invoke.bind(config);
    this.#locationHint =
      config.locationHint === undefined
        ? null
        : config.locationHint.bind(config);
  }

  /** Earliest time the holder of `key` accepts another request, if known. */
  nextRequestAt(key: string): number | undefined {
    return this.#nextRequestAt.get(key);
  }

  async request(key: string, message: PermitRequest): Promise<PermitGrant> {
    const response = await this.#invoke(this.#address(key), message);
    const parsed = v.safeParse(permitGrantSchema, response);

    if (!parsed.success) {
      throw new SemaphoreProtocolError(
        `Unexpected response to a permit request for "${key}"`
      );
    }

    this.#nextRequestAt.set(key, parsed.output.nextRequestAt);

    // Advisory state must stay bounded for high-cardinality keys.
    if (this.#nextRequestAt.size > 1_024) {
      const oldest = this.#nextRequestAt.keys().next().value;

      if (oldest !== undefined) {
        this.#nextRequestAt.delete(oldest);
      }
    }

    return parsed.output;
  }

  async sync(key: string, message: PermitSync): Promise<PermitSyncResult> {
    const response = await this.#invoke(this.#address(key), message);
    const parsed = v.safeParse(permitSyncResultSchema, response);

    if (!parsed.success) {
      throw new SemaphoreProtocolError(
        `Unexpected response to a permit sync for "${key}"`
      );
    }

    return parsed.output;
  }

  #address(key: string): SemaphoreAddress {
    if (!isNonEmptyString(key)) {
      throw new SemaphoreProtocolError(
        'Semaphore keys must be non-empty strings'
      );
    }

    const locationHint =
      this.#locationHint === null ? undefined : this.#locationHint(key);

    return locationHint === undefined ? { key } : { key, locationHint };
  }
}
