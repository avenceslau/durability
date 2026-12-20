import { FanoutSettlementError, FanoutTimeoutError } from './errors.js';
import * as v from 'valibot';
import { traceFunction } from '../shared/dev.js';
import { serializeError, type SerializedError } from '../shared/errors.js';
import type { LifecycleHooks } from '../shared/lifecycle.js';
import type { RoutingLoad } from '../routing/load.js';
import { createMemoize } from '../memoize/index.js';
import type { AttemptPolicy } from '../shared/policy.js';
import type { Engine } from '../scheduler/index.js';
import { deserialize } from '../shared/serialization.js';
import type { DurableTable } from '../shared/storage.js';
import type { DurabilityFanoutMessage, FanoutTarget } from './types.js';
import {
  deliveryRowSchema,
  attemptOf,
  type Claim,
  type FanoutStore,
} from './store.js';
import {
  infrastructureRetryMs,
  entity,
  deliveryIdentity,
  type DeliverySettlement,
} from './settlement.js';

type Settlement = {
  claim: Claim;
  finished?: boolean;
  completed?: boolean;
  outcome?: 'ack' | 'retry' | 'deadLetter';
  pending?: Promise<void>;
  storageError?: SerializedError;
};

export class BatchDelivery<Body> {
  readonly #engine: Engine;
  readonly #table: DurableTable & { channel: string };
  readonly #store: FanoutStore;
  readonly #emit: LifecycleHooks['emit'];
  readonly #settlement: DeliverySettlement<Body>;
  readonly #routing: RoutingLoad;

  constructor(
    engine: Engine,
    table: DurableTable & { channel: string },
    store: FanoutStore,
    emit: LifecycleHooks['emit'],
    settlement: DeliverySettlement<Body>,
    routing: RoutingLoad
  ) {
    this.#engine = engine;
    this.#table = table;
    this.#store = store;
    this.#emit = emit;
    this.#settlement = settlement;
    this.#routing = routing;
  }

  async deliver(
    target: FanoutTarget<Body>,
    claims: Claim[],
    policy: AttemptPolicy
  ): Promise<void> {
    const startedAt = Date.now();
    const finish = this.#routing.begin('outbound');

    const batch = { closed: false };
    const states: Settlement[] = claims.map((claim) => ({ claim }));

    const deliveries = states.map((state) => ({
      state,
      message: this.#message(state, policy, startedAt, batch),
    }));

    for (const claim of claims) {
      this.#emit({
        ...entity(claim),
        type: 'attempt_started',
        timestamp: startedAt,
        attempt: claim.row.attempt,
      });
    }

    let failure = serializeError(
      new Error('Consumer returned without settling the message')
    );

    const stored: Settlement[] = [];

    const close = () => {
      batch.closed = true;
    };

    const invoke = async () => {
      let invocationFailed = false;
      let invocationError: unknown;

      if (target.deliver) {
        try {
          await target.deliver(deliveries.map(({ message }) => message));
        } catch (error) {
          invocationFailed = true;
          invocationError = error;
        }
      } else {
        await Promise.all(
          deliveries.map(async ({ state, message }) => {
            try {
              await target.storage({
                id: message.deliveryId,
                messageId: message.id,
                target: message.target,
                body: message.body,
                enqueuedAt: message.enqueuedAt,
                storedAt: Date.now(),
                attempts: message.attempt,
              });
            } catch (error) {
              if (!batch.closed) {
                state.storageError = serializeError(error);
              }

              return;
            }

            if (!batch.closed) {
              stored.push(state);
            }
          })
        );
      }

      // A timed-out callback can return while a sibling's DLQ write is pending.
      if (batch.closed) {
        return;
      }

      close();

      if (target.deliver && target.ackOnReturn && !invocationFailed) {
        this.#ackUnsettled(states, startedAt);
      }

      this.#ackUnsettled(stored, startedAt);

      const settlements = await Promise.allSettled(
        states.map((state) => state.pending)
      );

      if (invocationFailed) {
        throw invocationError;
      }

      const rejected = settlements.find(
        (settlement) => settlement.status === 'rejected'
      );

      if (rejected?.status === 'rejected') {
        throw rejected.reason;
      }
    };

    try {
      await this.#settlement.deadline(invoke, policy.attemptTimeoutMs, close);
    } catch (error) {
      failure = serializeError(error);
    } finally {
      close();
      finish();
    }

    // A timeout skips the acknowledgement above; writes that finished in time
    // are still acknowledged rather than written again. Only that late
    // acknowledgement is awaited, under a deadline of its own: one the attempt
    // deadline already gave up on keeps its persisted claim deadline.
    const late = this.#ackUnsettled(stored, startedAt);

    if (late.length > 0) {
      try {
        await this.#settlement.deadline(
          () => Promise.allSettled(late.map((state) => state.pending)),
          infrastructureRetryMs
        );
      } catch (error) {
        if (!(error instanceof FanoutTimeoutError)) {
          throw error;
        }
      }
    }

    for (const state of states) {
      if (state.completed) {
        continue;
      }

      if (state.outcome !== undefined) {
        // Pending actions retain their persisted claim deadline. Failed actions
        // may have committed despite throwing; consult state before retrying.
        if (!state.finished) {
          continue;
        }

        const current = v.parse(
          v.optional(deliveryRowSchema),
          this.#engine.sql
            .exec(
              `SELECT * FROM durability_fanout_deliveries
                 WHERE channel = ? AND id = ?`,
              this.#table.channel,
              state.claim.row.id
            )
            .toArray()[0]
        );

        if (
          !current ||
          current.generation_id !== state.claim.row.generation_id ||
          current.attempt !== state.claim.row.attempt ||
          current.phase === 'dead_letter'
        ) {
          continue;
        }
      }

      state.outcome = 'retry';
      // eslint-disable-next-line no-await-in-loop
      await this.#settlement.retry(
        state.claim,
        policy,
        undefined,
        state.storageError ?? failure,
        startedAt
      );
    }
  }

  /** Acks every unsettled message of a batch in one transaction. */
  #ackUnsettled(states: Settlement[], startedAt: number): Settlement[] {
    const unsettled = states.filter((state) => state.outcome === undefined);

    if (unsettled.length === 0) {
      return unsettled;
    }

    const removed = this.#store.transaction((sql) => {
      const ids = new Set<string>();

      for (const { claim } of unsettled) {
        if (this.#store.removeDelivery(sql, claim.row)) {
          ids.add(claim.row.id);
        }
      }

      return ids;
    });

    for (const state of unsettled) {
      state.outcome = 'ack';
      state.pending = removed
        .then((ids) => {
          // A row a later attempt already reclaimed stays with that attempt.
          if (!ids.has(state.claim.row.id)) {
            return undefined;
          }

          state.completed = true;
          this.#emit({
            ...entity(state.claim),
            type: 'attempt_settled',
            timestamp: Date.now(),
            attempt: state.claim.row.attempt,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: 'completed',
          });

          return undefined;
        })
        .finally(() => {
          state.finished = true;
        });
      void state.pending.catch(() => undefined);
    }

    return unsettled;
  }

  #message(
    state: Settlement,
    policy: AttemptPolicy,
    startedAt: number,
    batch: { closed: boolean }
  ): DurabilityFanoutMessage<Body> {
    const { row, message } = state.claim;

    const identity = {
      deliveryId: deliveryIdentity(row),
      target: row.target_id,
    };

    const settle = (
      outcome: NonNullable<Settlement['outcome']>,
      action: () => Promise<void>
    ): Promise<void> => {
      if (batch.closed || state.outcome !== undefined) {
        return Promise.reject(
          new FanoutSettlementError(message.id, state.outcome)
        );
      }

      state.outcome = outcome;
      state.pending = action()
        .then(() => {
          state.completed = true;

          return undefined;
        })
        .finally(() => {
          state.finished = true;
        });
      void state.pending.catch(() => undefined);

      return state.pending;
    };

    return {
      id: message.id,
      ...identity,
      // SAFETY: enqueue is the only writer of message payloads, each
      // serialized from a Body.
      body: deserialize(message.payload) as Body,
      enqueuedAt: message.created_at,
      attempt: row.attempt,
      memoize: createMemoize(this.#engine.sql, this.#table, attemptOf(row)),
      ack: traceFunction(
        'DurabilityFanoutMessage.ack',
        () =>
          settle('ack', async () => {
            await this.#settlement.remove(row);
            this.#emit({
              ...entity(state.claim),
              type: 'attempt_settled',
              timestamp: Date.now(),
              attempt: row.attempt,
              durationMs: Math.max(0, Date.now() - startedAt),
              outcome: 'completed',
            });
          }),
        identity
      ),
      retry: traceFunction(
        'DurabilityFanoutMessage.retry',
        (delayMs?: number) => {
          if (
            delayMs !== undefined &&
            (!Number.isSafeInteger(delayMs) ||
              delayMs < 0 ||
              !Number.isSafeInteger(Date.now() + delayMs))
          ) {
            return Promise.reject(
              new RangeError(
                'delayMs must produce a non-negative safe-integer timestamp'
              )
            );
          }

          return settle('retry', () =>
            this.#settlement.retry(
              state.claim,
              policy,
              delayMs,
              { name: 'Retry', message: 'Retried by consumer' },
              startedAt
            )
          );
        },
        identity
      ),
      deadLetter: traceFunction(
        'DurabilityFanoutMessage.deadLetter',
        () =>
          settle('deadLetter', () =>
            this.#settlement.deadLetter(state.claim, 'explicit')
          ),
        identity
      ),
    };
  }
}
