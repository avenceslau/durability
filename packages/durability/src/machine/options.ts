import {
  StateMachine,
  type AnyStateMachine,
  type InspectionEvent,
} from 'xstate';
import * as v from 'valibot';
import { reportFailure } from '../errors.js';
import { isFunction, isThenable } from '../predicates.js';
import { assertChannel, defaultChannel } from '../scheduler/index.js';
import type { DurabilityMachineConfig } from './types.js';

/** A helper's configuration once validated. */
export type MachineOptions = {
  channel: string;
  machine: AnyStateMachine;
  destroyOnDone: 'afterDeliveries' | 'discardDeliveries' | undefined;
  inspect: ((event: InspectionEvent) => void) | undefined;
};

/** Validates a helper's configuration; throws a `TypeError` for what it cannot run. */
export const parseOptions = <TMachine extends AnyStateMachine>(
  config: DurabilityMachineConfig<TMachine>
): MachineOptions => {
  const channel = assertChannel(
    'DurabilityMachine',
    config.channel ?? defaultChannel
  );

  const machine: AnyStateMachine = config.machine;

  if (!(machine instanceof StateMachine)) {
    throw new TypeError('DurabilityMachine requires an XState machine');
  }

  const destroyOnDone = v.parse(
    v.optional(v.picklist(['afterDeliveries', 'discardDeliveries'])),
    config.destroyOnDone
  );

  const inspect = v.parse(
    v.optional(
      v.custom<(event: InspectionEvent) => void>(
        isFunction,
        'Expected a function'
      )
    ),
    config.inspect
  );

  const notifyInspector = async (event: InspectionEvent): Promise<void> => {
    try {
      const returned: unknown = inspect?.(event);

      if (isThenable(returned)) {
        await returned;
      }
    } catch (error) {
      reportFailure(
        'durability.machine.inspector_failed',
        { machine: machine.id },
        error
      );
    }
  };

  return {
    channel,
    machine,
    destroyOnDone,
    inspect: inspect === undefined ? undefined : notifyInspector,
  };
};
