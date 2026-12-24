import type * as v from 'valibot';
import { traceLifecycle } from '../shared/dev.ts';
import { defaultChannel, type Engine } from '../scheduler/index.ts';
import type {
  ScheduledRun,
  ScheduledRunEntity,
  DurabilityScheduleEvent,
  DurabilityScheduleConfig,
} from './types.ts';
import type { dueRowSchema } from './store.ts';

export class RunEvents {
  readonly channel: string;
  readonly #keyPrefix: string;
  readonly #keySuffix: string;
  readonly emit: (event: DurabilityScheduleEvent) => void;

  constructor(
    engine: Engine,
    channel: string,
    hook: NonNullable<DurabilityScheduleConfig['onLifecycleEvent']> | null
  ) {
    this.channel = channel;
    const objectId = engine.objectId();
    this.#keyPrefix = objectId === undefined ? '' : `${objectId}:`;
    // Default keys end in a digit and named keys in a quote, so the two never
    // meet, and the default channel keeps the keys it had before channels.
    this.#keySuffix =
      channel === defaultChannel ? '' : `:${JSON.stringify(channel)}`;
    this.emit = traceLifecycle(engine.emitter<DurabilityScheduleEvent>(hook));
  }

  #idempotencyKey(scheduledTime: number): string {
    return `${this.#keyPrefix}${scheduledTime}${this.#keySuffix}`;
  }

  describe(row: v.InferOutput<typeof dueRowSchema>): ScheduledRun {
    return {
      scheduledTime: row.scheduled_time,
      dueAt: row.due_at,
      idempotencyKey: this.#idempotencyKey(row.scheduled_time),
    };
  }

  entity(scheduledTime: number): ScheduledRunEntity {
    return {
      entityKind: 'scheduled_run',
      id: this.#idempotencyKey(scheduledTime),
      scheduledTime,
      timestamp: Date.now(),
    };
  }
}
