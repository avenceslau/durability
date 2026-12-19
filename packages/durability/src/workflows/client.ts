import * as v from 'valibot';
import { isEventId, isEventType, type WorkflowEventType } from './events.js';

const instanceId = v.pipe(
  v.string(),
  v.regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/, 'Invalid workflow instance ID')
);

const workflowEvent = v.object({
  eventId: v.custom<number>(isEventId),
  type: v.custom<WorkflowEventType>(isEventType),
  data: v.unknown(),
});

export type WorkflowEvent = v.InferOutput<typeof workflowEvent>;

interface SubscribeOptions {
  cursor?: number;
  filter?: readonly WorkflowEventType[];
  onError?: (error: Event) => void;
}

function eventQuery({ cursor, filter }: SubscribeOptions) {
  const query = new URLSearchParams();

  if (cursor !== undefined) {
    if (!isEventId(cursor)) {
      throw new TypeError('Invalid workflow cursor');
    }

    query.set('cursor', String(cursor));
  }

  if (filter !== undefined) {
    if (!filter.length || !filter.every(isEventType)) {
      throw new TypeError('Invalid workflow filter');
    }

    for (const type of new Set(filter)) {
      query.append('filter', type);
    }
  }

  const suffix = query.toString();

  return suffix ? `?${suffix}` : '';
}

function subscribe(
  url: string,
  listener: (event: WorkflowEvent) => void,
  options: SubscribeOptions
) {
  const source = new EventSource(url + eventQuery(options));
  const stop = () => source.close();
  source.addEventListener('end', stop);
  source.onerror = options.onError ?? null;
  source.onmessage = (message: MessageEvent<string>) => {
    let event: WorkflowEvent;

    try {
      event = v.parse(workflowEvent, JSON.parse(message.data));
    } catch {
      stop();
      options.onError?.(new Event('error'));

      return;
    }

    listener(event);
  };

  return stop;
}

export function workflow<Params>(baseUrl: string) {
  const base = baseUrl.replace(/\/$/, '');

  function get(id: string) {
    v.parse(instanceId, id);

    return {
      id,
      subscribe(
        listener: (event: WorkflowEvent) => void,
        options: SubscribeOptions = {}
      ) {
        return subscribe(`${base}/${id}/events`, listener, options);
      },
    };
  }

  return {
    get,
    async create({ params }: { params: Params }) {
      const response = await fetch(base || '/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ params }),
      });

      if (!response.ok) {
        throw new Error(`Workflow creation failed (${response.status})`);
      }

      const { id } = v.parse(
        v.object({ id: v.string() }),
        await response.json()
      );

      return get(id);
    },
  };
}
