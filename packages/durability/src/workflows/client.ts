import * as v from 'valibot';
import { isEventId, parseEventId } from './events.js';

const messageTag = v.object({ type: v.pipe(v.string(), v.nonEmpty()) });

function parseMessage(text: string) {
  try {
    const payload: unknown = JSON.parse(text);

    return v.is(messageTag, payload) ? payload : null;
  } catch {
    return null;
  }
}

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

    const eventId = parseEventId(event.lastEventId);
    const payload = parseMessage(event.data);

    if (eventId === null || payload === null) {
      close();
      options.onError?.(new Event('error'));

      return;
    }

    if (Object.prototype.hasOwnProperty.call(handlers, payload.type)) {
      // SAFETY: only the tag is validated here. Application fields rely on the paired Worker's projection.
      const projected = payload as Message;
      const type: Message['type'] = projected.type;

      handlers[type]?.(projected, { eventId });
    }
  };

  return close;
}

export const workflowEventClient = Object.freeze({ subscribe });
