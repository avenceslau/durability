import { workflowEvents } from 'durability/experimental/workflows';
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';

const videos = workflowEvents((event) => {
  switch (event.type) {
    case 'step_completed':
      return { type: 'finished', step: event.stepName };
    case 'sleep_started':
      return { type: 'waiting', seconds: event.durationMs / 1000 };
    case 'workflow_completed':
      return { type: 'ready' };
    default:
      return null;
  }
});

class MockEventSource extends EventTarget {
  static current: MockEventSource;
  close = vi.fn();
  onerror?: (error: Event) => void;
  onmessage?: (message: MessageEvent<string>) => void;

  constructor(readonly url: string) {
    super();
    MockEventSource.current = this;
  }

  send(data: string, lastEventId = '7') {
    this.onmessage?.(new MessageEvent('message', { data, lastEventId }));
  }
}

beforeEach(() => {
  vi.stubGlobal('EventSource', MockEventSource);
  vi.stubGlobal('location', new URL('https://example.com/app'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('infers only projected event names and the fields of each message', () => {
  type Handlers = Parameters<typeof videos.subscribe>[1];

  expectTypeOf<keyof Handlers>().toEqualTypeOf<
    'finished' | 'waiting' | 'ready'
  >();

  videos.subscribe('/feed', {
    finished(message, { eventId }) {
      expectTypeOf(message.step).toEqualTypeOf<string>();
      expectTypeOf(eventId).toEqualTypeOf<number>();
      // @ts-expect-error The projection does not expose the native output.
      void message.output;
    },
    waiting({ seconds }) {
      expectTypeOf(seconds).toEqualTypeOf<number>();
    },
  })();
});

it('dispatches matching messages and resumes without losing route parameters', () => {
  const finished = vi.fn();
  const onError = vi.fn();
  const onEnd = vi.fn();

  const stop = videos.subscribe(
    '/feed?lang=en&cursor=4',
    { finished },
    { cursor: 0, onError, onEnd }
  );

  const source = MockEventSource.current;
  expect(source.url).toBe('https://example.com/feed?lang=en&cursor=0');
  source.onerror?.(new Event('error'));
  expect(onError).toHaveBeenCalledOnce();
  expect(source.close).not.toHaveBeenCalled();
  source.send('{"type":"waiting","seconds":2}');
  source.send('{"type":"constructor"}');
  expect(finished).not.toHaveBeenCalled();
  source.send('{"type":"finished","step":"encode"}');
  expect(finished).toHaveBeenCalledWith(
    { type: 'finished', step: 'encode' },
    { eventId: 7 }
  );

  source.dispatchEvent(new Event('end'));
  expect(onEnd).toHaveBeenCalledOnce();
  stop();
  expect(source.close).toHaveBeenCalledOnce();
});

it('unsubscribes without signaling workflow completion', () => {
  const ready = vi.fn();
  const onEnd = vi.fn();
  const stop = videos.subscribe('/feed', { ready }, { onEnd });
  const source = MockEventSource.current;
  expect(source.url).toBe('/feed');
  stop();
  source.send('{"type":"ready"}');
  source.dispatchEvent(new Event('end'));
  expect(source.close).toHaveBeenCalledOnce();
  expect(onEnd).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalled();
});

it.each([
  ['{', '1'],
  ['{}', '1'],
  ['{"type":""}', '1'],
  ['{"type":"ready"}', '-1'],
  ['{"type":"ready"}', ''],
])('closes on malformed data or ID: %s %s', (data, id) => {
  const ready = vi.fn();
  const onError = vi.fn();
  videos.subscribe('/feed', { ready }, { onError });
  const source = MockEventSource.current;
  source.send(data, id);
  expect(ready).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledOnce();
  expect(source.close).toHaveBeenCalledOnce();
});

it('rejects a bad cursor before connecting', () => {
  const source = vi.fn();
  vi.stubGlobal('EventSource', source);
  expect(() => videos.subscribe('/feed', {}, { cursor: -1 })).toThrow(
    'Invalid workflow cursor'
  );
  expect(source).not.toHaveBeenCalled();
});
