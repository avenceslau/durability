import type { EventObject } from 'xstate';
import * as v from 'valibot';
import { reportFailure } from '../../shared/errors.ts';
import type { MachineModules } from './concepts.ts';
import {
  dueTimers,
  postponeTimer,
  type TimerRow,
} from '../persistence/store.ts';

export const failedDeliveryRetryMs = 15_000;

const timerKeySchema = v.looseObject({});

/**
 * Fires one due timer: XState takes the firing as an event, with the key and
 * the occurrence the timer was scheduled under, and decides whether it still
 * stands. A firing from a previous start is ignored before that step.
 */
const fireTimer = (
  { instances, transitions, emit }: MachineModules,
  row: TimerRow
): void => {
  const instance = instances.load(row.machine);

  const firing: EventObject & { occurrence?: number } = {
    type: 'xstate.timer',
    ...v.parse(timerKeySchema, JSON.parse(row.timer)),
  };

  if (row.occurrence !== null) {
    firing.occurrence = row.occurrence;
  }

  const accepted = transitions.apply({
    kind: 'timer',
    target: instance,
    event: firing,
    row,
  });

  const deletedStartId = instances.deletedStartDuringTimerPass(row.machine);

  if (deletedStartId !== undefined && instance.startId !== deletedStartId) {
    return;
  }

  emit(instance.key, { type: 'timer_fired', timer: row.timer, accepted });
};

export const fireDueTimers = (modules: MachineModules, now: number): void => {
  const { engine, instances, options } = modules;
  const { channel } = options;

  instances.withDeletedStartTracking(() => {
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
          postponeTimer(
            sql,
            channel,
            row,
            Date.now() + failedDeliveryRetryMs,
            instances.deletedStartDuringTimerPass(row.machine)
          );
        });
      }
    }
  });
};
