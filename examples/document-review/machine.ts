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
    collect: createAsyncLogic<Verdict, { documentId: string }>({
      run: () => Promise.reject(new Error('collect is not provided')),
    }),
  },
  delays: { deadline: week },
});

const archivingFinalState = (outcome: Outcome['outcome']) =>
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
      invoke: {
        src: 'collect',
        input: ({ context }) => ({ documentId: context.documentId }),
        onDone: ({ event }) => ({
          target: event.output.approved ? 'approved' : 'rejected',
          context: { comments: event.output.comments },
        }),
        onError: { target: 'failed' },
      },
      timeout: 'deadline',
      onTimeout: { target: 'expired' },
      on: { WITHDRAW: { target: 'withdrawn' } },
    },
    approved: archivingFinalState('approved'),
    rejected: archivingFinalState('rejected'),
    expired: archivingFinalState('expired'),
    withdrawn: archivingFinalState('withdrawn'),
    failed: archivingFinalState('failed'),
  },
});
