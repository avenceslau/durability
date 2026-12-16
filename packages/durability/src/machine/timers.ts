import type { EventObject } from 'xstate';
import * as v from 'valibot';
import { MachineUnsupportedError, reportFailure } from '../errors.js';
import type { MachineModules } from './concepts.js';
import { dueTimers, postponeTimer, type TimerRow } from './store.js';

/** How long an event that could not be committed waits before it is tried again. */
export const failedDeliveryRetryMs = 15_000;

const timerKeySchema = v.looseObject({});

/**
 * Fires one due timer: XState takes the firing as an event, with the key and
 * the occurrence the timer was scheduled under, and decides whether it still
 * stands. The commit of that step deletes the timer's row either way.
 */
const fireTimer = (
  { instances, transitions, emit, options }: MachineModules,
  row: TimerRow
): void => {
  const instance = instances.load(row.machine);

  // Child actors run in memory and set their timers there, so every stored
  // timer is one of the machine itself.
  if (row.source !== instance.execution?.rootAddress) {
    throw new MachineUnsupportedError(
      `The timer ${row.timer} of machine "${options.machine.id}" was set by the actor "${row.source}", which is not the machine`
    );
  }

  const firing: EventObject & { occurrence?: number } = {
    type: 'xstate.timer',
    ...v.parse(timerKeySchema, JSON.parse(row.timer)),
  };

  if (row.occurrence !== null) {
    firing.occurrence = row.occurrence;
  }

  const accepted = transitions.apply(instance, firing, 'helper', row);

  emit(instance.key, { type: 'timer_fired', timer: row.timer, accepted });
};

/**
 * Fires every timer that is due, earliest first. One that cannot be fired is
 * reported and looked at again later, and does not hold up the others.
 */
export const fireDueTimers = (modules: MachineModules, now: number): void => {
  const { engine, options } = modules;
  const { channel } = options;

  for (const row of dueTimers(engine.sql, channel, now)) {
    try {
      fireTimer(modules, row);
    } catch (error) {
      reportFailure(
        'durability.machine.timer_failed',
        { machine: options.machine.id, timer: row.timer },
        error
      );

      engine.commit((sql) => {
        postponeTimer(sql, channel, row, Date.now() + failedDeliveryRetryMs);
      });
    }
  }
};
