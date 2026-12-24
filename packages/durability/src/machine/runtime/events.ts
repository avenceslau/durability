import * as v from 'valibot';
import type { MachineInterruptedEvent } from '../types.ts';

export const eventSchema = v.looseObject({
  type: v.pipe(v.string(), v.minLength(1)),
});

export const reservedEventPrefixes = ['xstate.', 'durability.'];

export const interruptedEvent = (actorId: string): MachineInterruptedEvent => ({
  type: 'durability.interrupted',
  actorId,
});
