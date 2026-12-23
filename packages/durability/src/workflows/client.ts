import * as v from 'valibot';
import { isEventId } from './events.js';

const message = v.object({ type: v.pipe(v.string(), v.nonEmpty()) });

type Handlers<Message extends { type: string }> = {
  [Name in Message['type']]?: (
    message: Message & { type: Name },
    info: { eventId: number }
  ) => void;
};

interface SubscribeOptions {
  cursor?: number;
  onError?: (error: Event) => void;
  onEnd?: () => void;
}

function eventUrl(url: string, cursor?: number) {
  if (cursor === undefined) {
    return url;
  }

  if (!isEventId(cursor)) {
    throw new TypeError('Invalid workflow cursor');
  }

  const endpoint = new URL(url, globalThis.document?.baseURI ?? location.href);
  endpoint.searchParams.set('cursor', String(cursor));

  return endpoint.href;
}

export function subscribe<Message extends { type: string }>(
  url: string,
  handlers: Handlers<Message>,
  options: SubscribeOptions = {}
) {
  const source = new EventSource(eventUrl(url, options.cursor));
  let closed = false;

  function close() {
    if (!closed) {
      closed = true;
      source.close();
    }
  }

  source.addEventListener('end', () => {
    if (!closed) {
      close();
      options.onEnd?.();
    }
  });
  source.onerror = options.onError ?? null;
  source.onmessage = (event: MessageEvent<string>) => {
    if (closed) {
      return;
    }

    let data: unknown;
    const eventId = Number(event.lastEventId);

    try {
      if (!/^(0|[1-9]\d*)$/.test(event.lastEventId) || !isEventId(eventId)) {
        throw new Error('Invalid workflow event ID');
      }

      data = JSON.parse(event.data);

      if (!v.is(message, data)) {
        throw new TypeError('Invalid workflow message');
      }
    } catch {
      close();
      options.onError?.(new Event('error'));

      return;
    }

    if (Object.prototype.hasOwnProperty.call(handlers, data.type)) {
      // SAFETY: the paired Worker supplies the projected union; the tag selects its matching handler.
      const type = data.type as Message['type'];
      // SAFETY: the response is from the matching projection, not an arbitrary JSON endpoint.
      const received = data as Message;

      handlers[type]?.(received, { eventId });
    }
  };

  return close;
}

export const workflowEventClient = Object.freeze({ subscribe });
