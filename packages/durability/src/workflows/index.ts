/// <reference lib="esnext.disposable" preserve="true" />

import { reportFailure } from '../shared/errors.js';
import { isNonEmptyString, isNumber } from '../shared/predicates.js';
import { subscribe } from './client.js';
import { isEventId, parseEventId, type NativeEvent } from './events.js';

const heartbeatIntervalMs = 15_000;

interface Subscription extends Disposable {
  next(): Promise<IteratorResult<NativeEvent, void>>;
}

interface SubscribeOptions {
  cursor?: number;
}

interface Instance {
  subscribe(options?: SubscribeOptions): Promise<Subscription>;
}

type PublicData =
  | string
  | number
  | boolean
  | null
  | readonly PublicData[]
  | { [key: string]: PublicData | undefined };

function subscribeOptions(request: Request): SubscribeOptions | null {
  const query = new URL(request.url).searchParams;
  const cursors = query.getAll('cursor');
  const lastId = request.headers.get('Last-Event-ID');

  if (lastId === null && cursors.length > 1) {
    return null;
  }

  const text = lastId ?? cursors[0];

  if (text === undefined) {
    return {};
  }

  const cursor = parseEventId(text);

  return cursor === null ? null : { cursor };
}

type PublicMessage = { type: string; [key: string]: PublicData | undefined };

export interface WorkflowEvents<Message extends PublicMessage> {
  stream(request: Request, instance: Instance): Response;
  subscribe: typeof subscribe<Message>;
}

export function workflowEvents<const Message extends PublicMessage>(
  project: (event: NativeEvent) => Message | null
): WorkflowEvents<Message> {
  return {
    stream: (request: Request, instance: Instance) =>
      stream(request, instance, project),
    subscribe: subscribe<Message>,
  };
}

function stream(
  request: Request,
  instance: Instance,
  project: (event: NativeEvent) => PublicMessage | null
): Response {
  const options = subscribeOptions(request);

  if (!options) {
    return new Response('Invalid workflow cursor', { status: 400 });
  }

  const encoder = new TextEncoder();
  const { signal } = request;
  let subscription: Subscription | null = null;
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
    } catch (cause) {
      reportFailure('durability.workflow_events.dispose_failed', {}, cause);
    }
  }

  let controller: ReadableStreamDefaultController<Uint8Array>;

  function close() {
    controller.close();
    stop();
  }

  async function nextMessage(active: Subscription) {
    while (true) {
      // eslint-disable-next-line no-await-in-loop -- Only one RPC read may be pending.
      const { done, value } = await active.next();

      if (stopped || done) {
        return null;
      }

      const { eventId } = value;

      if (!isEventId(eventId)) {
        throw new Error('Invalid workflow event');
      }

      const projected = project(value);

      if (projected === null) {
        continue;
      }

      if (!isNonEmptyString(projected.type)) {
        throw new TypeError('Expected a public event type');
      }

      const message = JSON.stringify(projected, (_key, field: PublicData) => {
        if (isNumber(field) && !Number.isFinite(field)) {
          throw new TypeError(
            'Expected a finite number in the projected event'
          );
        }

        return field;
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
    } catch (cause) {
      if (stopped) {
        return;
      }

      reportFailure('durability.workflow_events.stream_failed', {}, cause);
      stop();
      controller.error(new Error('Workflow observation failed'));
    }
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;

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
