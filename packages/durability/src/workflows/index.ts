import { isEventId, isEventType, type WorkflowEventType } from './events.js';

const heartbeatIntervalMs = 15_000;

interface NativeEvent {
  eventId: number;
  type: WorkflowEventType;
  stepName?: string;
}

interface Subscription<Event> extends Disposable {
  next(): Promise<IteratorResult<Event, void>>;
}

interface SubscribeOptions {
  cursor?: number;
  filter?: WorkflowEventType[];
}

type PublicData =
  | string
  | number
  | boolean
  | null
  | readonly PublicData[]
  | { [key: string]: PublicData };

function subscribeOptions(request: Request): SubscribeOptions | null {
  const query = new URL(request.url).searchParams;
  const options: SubscribeOptions = {};
  const cursors = query.getAll('cursor');
  const lastId = request.headers.get('Last-Event-ID');

  if (lastId === null && cursors.length > 1) {
    return null;
  }

  const cursor = lastId ?? cursors[0] ?? null;

  if (cursor !== null) {
    if (!/^(0|[1-9]\d*)$/.test(cursor) || !isEventId(Number(cursor))) {
      return null;
    }

    options.cursor = Number(cursor);
  }

  const filter = query.getAll('filter');

  if (filter.length > 0) {
    if (!filter.every(isEventType) || new Set(filter).size !== filter.length) {
      return null;
    }

    options.filter = filter;
  }

  return options;
}

export function workflowEvents<Event extends NativeEvent>(
  request: Request,
  instance: {
    subscribe(options?: SubscribeOptions): Promise<Subscription<Event>>;
  },
  { project }: { project(event: Event): PublicData }
): Response {
  const options = subscribeOptions(request);

  if (!options) {
    return new Response('Invalid workflow cursor or filter', { status: 400 });
  }

  const encoder = new TextEncoder();
  const { signal } = request;
  let subscription: Subscription<Event> | null = null;
  let stopped = false;
  let reading = false;
  let heartbeat: ReturnType<typeof setTimeout> | null = null;

  function clearHeartbeat() {
    if (heartbeat !== null) {
      clearTimeout(heartbeat);
      heartbeat = null;
    }
  }

  function stop() {
    stopped = true;
    clearHeartbeat();
    signal.removeEventListener('abort', close);
    const active = subscription;
    subscription = null;

    try {
      active?.[Symbol.dispose]();
    } catch {
      // Observation is over; a failed disposal must not change how the body ends.
    }
  }

  let controller: ReadableStreamDefaultController<Uint8Array>;

  function close() {
    controller.close();
    stop();
  }

  async function nextMessage(active: Subscription<Event>) {
    while (true) {
      // eslint-disable-next-line no-await-in-loop -- Only one RPC read may be pending.
      const { done, value } = await active.next();

      if (stopped || done) {
        return null;
      }

      const { eventId, type } = value;

      if (!isEventId(eventId) || !isEventType(type)) {
        throw new Error('Invalid workflow event');
      }

      const projected = project(value);

      if (projected === null) {
        continue;
      }

      const message = JSON.stringify({
        eventId,
        type,
        data: projected,
      });

      return encoder.encode(`id: ${eventId}\ndata: ${message}\n\n`);
    }
  }

  const readEvent = async () => {
    reading = true;

    try {
      subscription ??= await instance.subscribe(options);

      if (stopped) {
        stop();

        return;
      }

      const message = await nextMessage(subscription);

      if (stopped) {
        return;
      }

      if (message === null) {
        controller.enqueue(encoder.encode('event: end\ndata: {}\n\n'));
        close();

        return;
      }

      clearHeartbeat();
      reading = false;
      controller.enqueue(message);
    } catch {
      stop();
      controller.error(new Error('Workflow observation failed'));
    }
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(stream) {
        controller = stream;

        if (signal.aborted) {
          close();

          return;
        }

        signal.addEventListener('abort', close);
      },
      pull() {
        // Idle sockets may not report a disconnect until the next write.
        heartbeat ??= setTimeout(() => {
          heartbeat = null;
          controller.enqueue(encoder.encode(': keep-alive\n\n'));
        }, heartbeatIntervalMs);

        if (!reading) {
          void readEvent();
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 }
  );

  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
    },
  });
}
