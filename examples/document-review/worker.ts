/**
 * `DurabilityMachine` and `DurabilityOutbox` composed in one Durable Object,
 * one object per document review.
 *
 * The machine in `machine.ts` decides. Its messages (the invitation, the
 * archived outcome) are staged in an outbox in the commit of the transition
 * that sends them, delivered at least once in the order they were staged,
 * and answered with an event inside the commit that settles them. Its live
 * work (`collect`) runs in memory while the review is open, and its deadline
 * is a durable timer.
 * Once the review is over and the outcome is archived, the object deletes
 * its own storage.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  DurabilityOutbox,
  type QueuedOutboxEntry,
} from 'durability/experimental';
import { DurabilityMachine } from 'durability/xstate';
import { Hono } from 'hono';
import * as v from 'valibot';
import { createAsyncLogic } from 'xstate';
import {
  reviewMachine,
  verdictSchema,
  type Outcome,
  type ReviewInput,
  type Verdict,
} from './machine';

type Env = {
  REVIEWS: DurableObjectNamespace<Review>;
  REVIEWERS: Fetcher;
  ARCHIVE: R2Bucket;
};

/** What the review sends out, in the order its transitions committed. */
type ReviewMessage =
  | ({ kind: 'invite' } & ReviewInput)
  | ({ kind: 'archive' } & Outcome);

const pollMs = 30_000;
const pollTimeoutMs = 10_000;

// The reviewers service answers 204 until every reviewer has decided.
const verdictReadyStatus = 200;
const reviewersSchema = v.array(v.string());

export class Review extends DurableObject<Env> {
  private readonly outbox = new DurabilityOutbox<ReviewMessage>({
    context: this.ctx,
    mode: 'queue',
    deliver: (entry) => this.deliver(entry),
    // Both run inside the commit that deletes the entry, so the machine's
    // next state is written with it, once. A review that was withdrawn
    // meanwhile has no transition for the reply and refuses it.
    onDelivered: ({ value: message }) => {
      if (message.kind === 'invite') {
        this.review.send({
          type: 'INVITED',
          invited: message.reviewers.length,
        });
      }
    },
    onDeadLettered: ({ value: message }) => {
      if (message.kind === 'invite') {
        this.review.send({ type: 'INVITE_FAILED' });
      }
    },
  });

  private readonly review = new DurabilityMachine({
    context: this.ctx,
    machine: reviewMachine.provide({
      actions: {
        // An action runs inside the transition's commit: the message exists
        // exactly when the transition does. The action's idempotency key
        // is the entry's key, and is what the receiver deduplicates on.
        invite: (invitation) => {
          this.outbox.stageSync(this.review.idempotencyKey(), {
            kind: 'invite',
            ...invitation,
          });
        },
        archive: (outcome) => {
          this.outbox.stageSync(this.review.idempotencyKey(), {
            kind: 'archive',
            ...outcome,
          });
        },
      },
      actors: {
        // Started when `collecting` is entered and aborted when it is left.
        // An eviction ends it; the next wake of the object starts it again,
        // so it must be safe to run from the beginning.
        collect: createAsyncLogic<Verdict, { documentId: string }>({
          run: ({ input, signal }) =>
            this.waitForVerdict(input.documentId, signal),
        }),
      },
    }),
    // The storage is deleted once the review is over and the outbox has
    // delivered the outcome.
    destroyOnDone: 'afterDeliveries',
  });

  /** Starts the review. Calling it again returns the review as it is now. */
  open(input: ReviewInput) {
    return this.review.start(input).value;
  }

  /** Withdraws the review, and answers whether it still could be. */
  withdraw() {
    // A review that is over has deleted its storage: this instance still
    // holds the final snapshot, and a later one has none.
    if (this.review.snapshot?.status !== 'active') {
      return false;
    }

    return this.review.send({ type: 'WITHDRAW' }).accepted;
  }

  /** Read from memory: no storage access after the first call. */
  status() {
    return this.review.snapshot?.value;
  }

  alarm(info?: AlarmInvocationInfo) {
    return this.review.alarm(info);
  }

  /**
   * Delivers one message. It is retried with the outbox's policy, and the
   * entry's key is the same for every attempt, so a receiver can ignore a
   * repeat.
   */
  private async deliver({
    key,
    value: message,
    signal,
  }: QueuedOutboxEntry<ReviewMessage>): Promise<void> {
    if (message.kind === 'archive') {
      await this.env.ARCHIVE.put(
        `reviews/${message.documentId}.json`,
        JSON.stringify(message)
      );

      return;
    }

    const response = await this.env.REVIEWERS.fetch(
      'https://reviewers/invitations',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify({
          documentId: message.documentId,
          reviewers: message.reviewers,
        }),
        signal,
      }
    );

    if (!response.ok) {
      throw new Error(`Inviting failed with ${response.status}`);
    }
  }

  private async waitForVerdict(
    documentId: string,
    signal: AbortSignal
  ): Promise<Verdict> {
    for (;;) {
      // A request that hangs must not hold the review open: it is given up
      // after a while and asked again. `signal` aborts when the state is
      // left, which ends the wait below and with it the work.
      // eslint-disable-next-line no-await-in-loop
      const response = await this.env.REVIEWERS.fetch(
        `https://reviewers/verdicts/${documentId}`,
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(pollTimeoutMs)]),
        }
      ).catch(() => undefined);

      if (response?.status === verdictReadyStatus) {
        // eslint-disable-next-line no-await-in-loop
        return v.parse(verdictSchema, await response.json());
      }

      // eslint-disable-next-line no-await-in-loop
      await scheduler.wait(pollMs, { signal });
    }
  }
}

const app = new Hono<{ Bindings: Env }>();

app.post('/:documentId/open', async (c) => {
  const documentId = c.req.param('documentId');
  let body: unknown;

  try {
    body = await c.req.json();
  } catch {
    return c.text('Expected a JSON array of reviewer IDs', 400);
  }

  const reviewers = v.safeParse(reviewersSchema, body);

  if (!reviewers.success) {
    return c.text('Expected a JSON array of reviewer IDs', 400);
  }

  const review = c.env.REVIEWS.getByName(documentId);

  return c.json(await review.open({ documentId, reviewers: reviewers.output }));
});

app.post('/:documentId/withdraw', async (c) => {
  const review = c.env.REVIEWS.getByName(c.req.param('documentId'));

  return (await review.withdraw())
    ? c.text('withdrawn')
    : c.text('The review is already over', 409);
});

app.get('/:documentId/status', async (c) => {
  const review = c.env.REVIEWS.getByName(c.req.param('documentId'));

  return c.json((await review.status()) ?? null);
});

app.notFound((c) =>
  c.text(
    'Expected POST /:documentId/(open|withdraw) or GET /:documentId/status',
    404
  )
);

export default app;
