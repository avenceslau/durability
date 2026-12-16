/**
 * The state machine of one document review. It only decides. What it asks of
 * the outside is either a message, which an action hands to the Durable
 * Object to deliver, or live work, which the Durable Object runs for as long
 * as the state that invokes it is active.
 */
import * as v from 'valibot';
import { createAsyncLogic, setup, types } from 'xstate';

export type ReviewInput = { documentId: string; reviewers: string[] };

export const verdictSchema = v.object({
  approved: v.boolean(),
  comments: v.number(),
});

export type Verdict = v.InferOutput<typeof verdictSchema>;

export type Outcome = {
  documentId: string;
  outcome: 'approved' | 'rejected' | 'expired' | 'withdrawn' | 'failed';
  comments: number;
};

type ReviewContext = ReviewInput & { invited: number; comments: number };

const week = 7 * 24 * 60 * 60 * 1000;

const reviewSetup = setup({
  schemas: {
    context: types<ReviewContext>(),
    input: types<ReviewInput>(),
    events: {
      WITHDRAW: types<{}>(),
      // The replies to the invitation the machine sent.
      INVITED: types<{ invited: number }>(),
      INVITE_FAILED: types<{}>(),
    },
  },
  // The Durable Object replaces both with ones that stage a message.
  actions: {
    invite: (_invitation: ReviewInput): void => undefined,
    archive: (_outcome: Outcome): void => undefined,
  },
  actors: {
    // The Durable Object replaces it with one that asks the reviewers service.
    collect: createAsyncLogic<Verdict, { documentId: string }>({
      run: () => Promise.reject(new Error('collect is not provided')),
    }),
  },
  delays: { deadline: week },
});

/** A final state that hands the review's outcome over to be archived. */
const over = (outcome: Outcome['outcome']) =>
  reviewSetup.createStateConfig({
    type: 'final',
    entry: ({ context, actions }, enq) => {
      enq(actions.archive, {
        documentId: context.documentId,
        outcome,
        comments: context.comments,
      });
    },
  });

export const reviewMachine = reviewSetup.createMachine({
  id: 'review',
  version: '1',
  initial: 'inviting',
  context: ({ input }) => ({ ...input, invited: 0, comments: 0 }),
  states: {
    inviting: {
      // A message: staged in the commit that enters the state, delivered at
      // least once, and answered by INVITED or INVITE_FAILED.
      entry: ({ context, actions }, enq) => {
        enq(actions.invite, {
          documentId: context.documentId,
          reviewers: context.reviewers,
        });
      },
      on: {
        INVITED: ({ event }) => ({
          target: 'collecting',
          context: { invited: event.invited },
        }),
        INVITE_FAILED: { target: 'failed' },
        WITHDRAW: { target: 'withdrawn' },
      },
    },
    collecting: {
      // Live work: runs in memory for as long as the review is open.
      invoke: {
        src: 'collect',
        input: ({ context }) => ({ documentId: context.documentId }),
        onDone: ({ event }) => ({
          target: event.output.approved ? 'approved' : 'rejected',
          context: { comments: event.output.comments },
        }),
        onError: { target: 'failed' },
      },
      // The deadline belongs to the state: leaving it removes the timer.
      timeout: 'deadline',
      onTimeout: { target: 'expired' },
      on: { WITHDRAW: { target: 'withdrawn' } },
    },
    approved: over('approved'),
    rejected: over('rejected'),
    expired: over('expired'),
    withdrawn: over('withdrawn'),
    failed: over('failed'),
  },
});
