import type {
  DurabilityLifecycleEvent,
  LifecycleHook,
} from '../shared/lifecycle.js';
import type {
  DurabilityMethodOptions,
  ExecutionPolicyOptions,
} from '../shared/policy.js';
import type { SchedulerAttachment } from '../scheduler/index.js';
import type { DurableMemoize } from '../memoize/index.js';

/**
 * The context passed to a durable operation handler for each attempt.
 *
 * @example
 * ```ts
 * const sendEmail = async ({ id, payload, signal }: DurableCall<EmailPayload>) =>
 *   fetch(payload.url, {
 *     method: 'POST',
 *     headers: { 'Idempotency-Key': id },
 *     signal,
 *   });
 * ```
 */
export type DurableCall<Payload> = {
  /**
   * The stable idempotency key supplied when the operation was registered. This
   * is the operation's logical identity: key any external deduplication or
   * once-only effect by `id`, never by `attempt`.
   */
  id: string;
  /** The handler name used to register the operation. */
  operation: string;
  /** The JSON-serializable payload supplied when the operation was registered. */
  payload: Payload;
  /**
   * The one-based attempt ordinal, durably recorded before the handler runs. It
   * is retry and logging context, not a record of what the handler did: never
   * gate once-only work on it (such as `attempt === 1`). Key such work on
   * durable state keyed by `id` instead. See the README identity glossary.
   */
  attempt: number;
  /** Aborts when the attempt exceeds its configured timeout. */
  signal: AbortSignal;
  /** Persists a callback's result by key so a retry of this operation reuses it. */
  memoize: DurableMemoize;
};

/** A function that executes one attempt of a durable operation. */
export type DurableHandler<Payload, Result> = (
  call: DurableCall<Payload>
) => Result | Promise<Result>;

export type HandlerMap = Record<string, (...args: never[]) => unknown>;

type HandlerPayload<Handler> = Handler extends (
  call: DurableCall<infer Payload>
) => unknown
  ? Payload
  : never;

type HandlerResult<Handler> = Handler extends (...args: never[]) => infer Result
  ? Awaited<Result>
  : never;

/** Result types of every operation, keyed by handler name. */
export type OperationResults<Handlers extends HandlerMap> = {
  [Operation in Extract<keyof Handlers, string>]: HandlerResult<
    Handlers[Operation]
  >;
};

type DurableOperationInput<Handler> = {
  /** Stable idempotency key; bound to the operation and its payload. */
  id: string;
  /** JSON-serializable input passed to the operation handler. */
  payload: HandlerPayload<Handler>;
};

/**
 * The persisted state and result of a durable operation.
 *
 * Operation methods only wait for durable registration, not handler completion.
 * Call `getResult` later and narrow on `status` before reading a result or error.
 */
export type DurableOperationResult<Result> =
  | {
      /** No operation exists for the supplied idempotency key. */
      status: 'not_found';
    }
  | {
      /** The operation is waiting to run or retry. */
      status: 'pending';
      /** The number of attempts already started. */
      attempt: number;
      /** Unix timestamp in milliseconds when the next attempt becomes eligible. */
      nextAttemptAt: number;
      /** The previous attempt's error message, or null before the first attempt. */
      lastError: string | null;
    }
  | {
      /** The operation exhausted its attempts or failed with a non-retryable error. */
      status: 'failed';
      /** The number of attempts that were started. */
      attempt: number;
      /** The terminal error's serialized name and message. */
      error: { name: string; message: string };
    }
  | {
      /** The operation completed successfully. */
      status: 'completed';
      /** The handler's persisted return value. */
      result: Result;
    };

type OperationEvent = Extract<
  DurabilityLifecycleEvent,
  { entityKind: 'operation' }
>;

type TypedOperationEvent<
  Operation extends string,
  Result,
> = OperationEvent extends infer Event
  ? Event extends { outcome: 'completed' }
    ? Omit<Event, 'operation' | 'result'> & {
        operation: Operation;
        /** Present only when the instance was created with `includeResults: true`. */
        result?: Result;
      }
    : Event extends object
      ? Omit<Event, 'operation'> & { operation: Operation }
      : never
  : never;

/**
 * A lifecycle event for one of this instance's operations. Completed events
 * carry the handler's typed result only when the instance is created with
 * `includeResults: true`.
 */
export type DurabilityOperationEvent<Handlers extends HandlerMap> =
  | {
      [Operation in Extract<keyof Handlers, string>]: TypedOperationEvent<
        Operation,
        HandlerResult<Handlers[Operation]>
      >;
    }[Extract<keyof Handlers, string>]
  | Extract<DurabilityLifecycleEvent, { type: 'purged' }>;

/** Registers calls for one handler and reads their persisted results. */
export type DurableOperation<Handler> = ((
  input: DurableOperationInput<Handler>
) => Promise<void>) & {
  /** Reads the persisted state for an idempotency key. */
  getResult: (
    idempotencyKey: string
  ) => Promise<DurableOperationResult<HandlerResult<Handler>>>;
};

/**
 * Configuration for durable operations.
 *
 * @example
 * ```ts
 * const options: DurabilityOptions<typeof handlers> = {
 *   attemptTimeoutMs: 30_000,
 *   retries: { maxAttempts: 5 },
 *   methods: {
 *     resizeImage: { attemptTimeoutMs: 60_000, retries: { maxAttempts: 2 } },
 *   },
 * };
 * ```
 */
export type DurabilityOptions<Handlers extends HandlerMap = HandlerMap> =
  ExecutionPolicyOptions & {
    /** Execution policy overrides keyed by handler name. */
    methods?: Partial<
      Record<Extract<keyof NoInfer<Handlers>, string>, DurabilityMethodOptions>
    >;
    /** Receives best-effort, non-durable lifecycle metrics events. */
    onLifecycleEvent?: LifecycleHook;
    /**
     * Attach the handler's return value to `completed` lifecycle events.
     * Off by default so results never reach telemetry sinks unintentionally;
     * enable only when the sink is trusted with result content.
     */
    includeResults?: boolean;
  };

/**
 * Constructor configuration: the operation handlers, their policies, and
 * either a shared `scheduler` or the Durable Object `context` (plus scheduler
 * options) to create a private one.
 */
export type DurabilityConfig<Handlers extends HandlerMap = HandlerMap> =
  DurabilityOptions<Handlers> &
    SchedulerAttachment & {
      /** Operation handlers keyed by the method names they become. */
      handlers: Handlers;
      /**
       * Stable channel ID. Instances on one scheduler share storage,
       * partitioned by channel; call IDs are unique within a channel, and
       * each instance runs, lists and purges only its own. A library should
       * use its own channel so its calls never meet the application's.
       * Defaults to `default`.
       */
      channel?: string;
    };
