import type {
  AnyStateMachine,
  EventObject,
  InspectionEvent,
  TimerKey,
} from 'xstate';
import { createDurable } from 'xstate/durable';
import { MachineUnsupportedError } from '../errors.js';
import type { MachineExecution } from './concepts.js';

/** What the helper does for XState's execution of one instance. */
export type ExecutionHost = {
  /** The index XState gives the execution's first transition. */
  transitionIndex: number;
  /** Takes what a running child actor sends the machine: its result, its error, or an event of its own. */
  deliverActorEvent(event: EventObject): void;
  /** `source` is the address of the actor that set the timer. */
  scheduleTimer(source: string, timer: TimerKey, delayMs: number): void;
  cancelTimer(source: string, timer: TimerKey): void;
  /** Absent when the application inspects nothing. */
  inspect: ((event: InspectionEvent) => void) | undefined;
};

const neverCalled = (operation: string) => (): never => {
  throw new Error(
    `${operation} belongs to XState's own execution loop, which the helper does not run`
  );
};

/**
 * Creates XState's execution of one instance. The helper uses its
 * synchronous half: XState computes each transition and names its effects,
 * and the helper carries the effects out itself, inside the commit or after
 * it, instead of handing them to XState's asynchronous loop. What an effect
 * asks of the host then arrives here, on the caller's stack.
 */
export const createExecution = (
  machine: AnyStateMachine,
  host: ExecutionHost
): MachineExecution =>
  createDurable(
    machine,
    {
      transitionIndex: host.transitionIndex,
      scheduleTimer: (source, timer, delayMs) => {
        host.scheduleTimer(source.address, timer, delayMs);
      },
      cancelTimer: (source, timer) => {
        host.cancelTimer(source.address, timer);
      },
      enqueueRootEvent: (_source, event) => {
        host.deliverActorEvent(event);
      },
      runStep: () => {
        throw new MachineUnsupportedError(
          'A child actor of a durable machine runs in memory, so its steps are not recorded; stage a message in an outbox for work that must not repeat'
        );
      },
      executeAction: neverCalled('executeAction'),
      waitForEvent: neverCalled('waitForEvent'),
    },
    host.inspect === undefined ? {} : { inspect: host.inspect }
  );
