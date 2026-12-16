import * as v from 'valibot';
import type { MachineInterruptedEvent } from './types.js';

export const eventSchema = v.looseObject({
  type: v.pipe(v.string(), v.minLength(1)),
});

/** Prefixes of the event types only XState or the helper sends a machine. */
export const reservedEventPrefixes = ['xstate.', 'durability.'];

export const interruptedEvent = (actorId: string): MachineInterruptedEvent => ({
  type: 'durability.interrupted',
  actorId,
});
