import { Engine } from './engine.js';
import { traceMethods } from '../shared/dev.js';
import type { SerializedError } from '../shared/errors.js';
import { isFunction } from '../shared/predicates.js';

/** The Durable Object state durability needs: storage plus optional `waitUntil`. */
export type DurabilityContext = Pick<DurableObjectState, 'storage'> &
  Partial<Pick<DurableObjectState, 'waitUntil'>>;

/** Options for the scheduler shared by every durability helper in one Durable Object. */
export type DurabilitySchedulerOptions = {
  /** Maximum handlers running at once across eager operations and alarm work. Defaults to 10. */
  alarmConcurrency?: number;
  /** Physical-alarm delay from 1 to 15 seconds. Defaults to 15 seconds. */
  alarmMinDelayMs?: number;
  /** Time before a running alarm hands unfinished work to a new alarm. Defaults to 14 minutes. */
  alarmHandoffMs?: number;
  /**
   * Experimental. Start due work from in-memory timers at its exact scheduled
   * time, independent of `alarmMinDelayMs`, and let newly due work run without
   * waiting behind long-running handlers. The physical alarm stays armed as the
   * eviction fallback. Off by default.
   */
  liveTimers?: boolean;
  /**
   * Called each time an alarm run fails and the scheduler re-arms its own
   * fallback alarm instead of letting the platform retry, for example to send
   * the error to an external service. Best effort: it runs after the fallback is
   * armed, a returned promise is passed to `waitUntil`, and a throw or rejection
   * is only logged, so it never changes scheduling.
   */
  onAlarmRetry?: (info: AlarmRetryInfo) => void | Promise<void>;
};

/** Details of a failed alarm run passed to `onAlarmRetry`. */
export type AlarmRetryInfo = {
  error: SerializedError;
  /** Delay until the re-armed fallback alarm fires. */
  retryInMs: number;
  /** The platform's retry count for this alarm invocation, when it provided one. */
  retryCount?: number;
  /** Whether the platform marked this invocation as a retry, when it provided one. */
  isRetry?: boolean;
  /** The owning Durable Object's ID, when the context carries one. */
  objectId?: string;
};

/** Configuration for a scheduler shared by several helpers. */
export type DurabilitySchedulerConfig = DurabilitySchedulerOptions & {
  context: DurabilityContext;
};

/**
 * How a helper attaches to the object's scheduler: through a
 * {@link DurabilityScheduler}, or from the Durable Object context, which joins
 * the scheduler already there or creates it with the given options.
 */
export type SchedulerAttachment =
  | { scheduler: DurabilityScheduler; context?: never }
  | (DurabilitySchedulerConfig & { scheduler?: never });

const engines = new WeakMap<DurabilityScheduler, Engine>();

type ObjectScheduler = { engine: unknown; installation: symbol };

// Every copy of this package in an isolate shares the registry, so a second
// copy reaching the same object is caught instead of fighting over its alarm.
const installation = Symbol('durability installation');
const registryKey: unique symbol = Symbol.for('durability.object-schedulers');

// SAFETY: registryKey is this package's registered symbol, and every copy
// stores only a WeakMap<object, ObjectScheduler> under it on globalThis.
const globalRegistry = globalThis as {
  [registryKey]?: WeakMap<object, ObjectScheduler>;
};

const objectSchedulers = (globalRegistry[registryKey] ??= new WeakMap<
  object,
  ObjectScheduler
>());

/** The one engine behind every scheduler and helper of a Durable Object. */
const engineForObject = (config: DurabilitySchedulerConfig): Engine => {
  const { context } = config;
  const existing = objectSchedulers.get(context.storage);

  if (existing === undefined) {
    const engine = new Engine(context, config);
    objectSchedulers.set(context.storage, { engine, installation });

    return engine;
  }

  if (existing.installation !== installation) {
    throw new Error(
      'Another copy of durability is already attached to this Durable Object; install durability once, for example as a peer dependency'
    );
  }

  // SAFETY: the installation matches, so this copy of the module created the
  // entry above with `new Engine`.
  const engine = existing.engine as Engine;
  engine.attach(context, config);

  return engine;
};

/**
 * Owns the Durable Object's physical alarm, storage, and concurrency pool so
 * every durability helper on the object shares them.
 *
 * A Durable Object has one scheduler. Constructing another for the same
 * object, or a helper from the object's context, joins it; scheduler options
 * merge, and a different value for an option already set throws. Delegate the
 * object's `alarm` method to {@link DurabilityScheduler.alarm} or to any
 * helper's `alarm`: each runs the due work of every helper on the object.
 *
 * @example
 * ```ts
 * class Jobs extends DurableObject<Env> {
 *   private readonly scheduler = new DurabilityScheduler({ context: this.ctx });
 *   private readonly durability = new Durability({
 *     scheduler: this.scheduler,
 *     handlers,
 *   });
 *   private readonly alarms = new DurabilityAlarms({
 *     scheduler: this.scheduler,
 *     handlers: alarmHandlers,
 *   });
 *
 *   alarm(info?: AlarmInvocationInfo) {
 *     return this.scheduler.alarm(info);
 *   }
 * }
 * ```
 */
export class DurabilityScheduler {
  constructor(config: DurabilitySchedulerConfig) {
    engines.set(this, engineForObject(config));
  }

  /** Runs due work for every attached helper and re-arms the physical alarm. */
  alarm(info?: AlarmInvocationInfo): Promise<void> {
    return engineFor({ scheduler: this }).alarm(info);
  }

  /**
   * Runs `callback` once after `delayMs`, like the global `setTimeout`, and
   * returns a function that cancels it. The timeout shares one native timer
   * with every helper on the object, so any number of them can be pending
   * without reaching the runtime's limit of 10,000 native timers.
   *
   * The timeout exists only in memory and an eviction drops it; schedule work
   * that must survive one with `DurabilityAlarms`. Callbacks due at the same
   * time run one after another in the same task, and one that throws is
   * reported as `durability.timer.callback_failed` instead of being thrown.
   */
  setTimeout(callback: () => void, delayMs: number): () => void {
    if (!isFunction(callback)) {
      throw new TypeError('callback must be a function');
    }

    return engineFor({ scheduler: this }).timer.schedule(callback, delayMs);
  }

  /**
   * Deletes everything the Durable Object stores, including its alarm, for an
   * object whose work is over. No new handler starts once this is called. It
   * waits up to `waitMs` (default 30 seconds) for running operation and named
   * alarm attempts to settle, aborts the ones still running, and then deletes
   * the storage. Afterwards every write through a helper on this scheduler
   * throws {@link DurabilityDestroyedError}; the next instance of the object
   * starts empty.
   *
   * Outbox publications and deliveries in flight are waited for the same way,
   * and a queue-mode delivery still running is aborted; no outbox starts
   * another. Work in flight in other helpers, such as a fanout delivery, is
   * not waited for: let it drain first.
   */
  destroy(options: { waitMs?: number } = {}): Promise<void> {
    return engineFor({ scheduler: this }).destroy(options.waitMs);
  }
}

traceMethods(DurabilityScheduler.prototype, 'DurabilityScheduler');

/** Resolves the engine a helper attaches to: the object's one scheduler. */
export const engineFor = (attachment: SchedulerAttachment): Engine => {
  if (attachment.scheduler === undefined) {
    return engineForObject(attachment);
  }

  const engine = engines.get(attachment.scheduler);

  if (!engine) {
    throw new Error('Unknown DurabilityScheduler instance');
  }

  return engine;
};

export {
  Engine,
  assertChannel,
  defaultChannel,
  type ActiveExecution,
  type ChannelParticipant,
  type Participant,
  type SettlementListener,
  type ExecutionSpec,
} from './engine.js';
