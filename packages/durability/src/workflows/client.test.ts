import {
  workflow,
  type WorkflowEvent,
} from 'durability/experimental/workflows/client';
import { afterEach, expect, it, vi } from 'vitest';

const videos = workflow<{ videoId: string }>('/videos/');

class MockEventSource extends EventTarget {
  static current: MockEventSource;
  close = vi.fn();
  onerror?: (error: Event) => void;
  onmessage?: (message: MessageEvent<string>) => void;

  constructor(readonly url: string) {
    super();
    MockEventSource.current = this;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('posts params to the application, then opens a resumable EventSource', async () => {
  const fetch = vi.fn(async () => Response.json({ id: 'run-1' }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('EventSource', MockEventSource);
  const params = { videoId: 'v42' };
  const instance = await videos.create({ params });
  expect(fetch).toHaveBeenCalledWith('/videos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params }),
  });
  expect(instance.id).toBe('run-1');
  const listener = vi.fn<(event: WorkflowEvent) => void>();
  const onError = vi.fn();
  instance.subscribe(listener, {
    cursor: 0,
    filter: ['step_completed', 'workflow_completed'],
    onError,
  });
  const source = MockEventSource.current;
  expect(source.url).toBe(
    '/videos/run-1/events?cursor=0&filter=step_completed&filter=workflow_completed'
  );
  source.onerror?.(new Event('error'));
  expect(onError).toHaveBeenCalledOnce();
  expect(source.close).not.toHaveBeenCalled();

  const event = {
    type: 'step_completed',
    eventId: 7,
    data: 'encoding',
  };

  source.onmessage?.(
    new MessageEvent('message', { data: JSON.stringify(event) })
  );
  expect(listener).toHaveBeenCalledWith(event);
  source.dispatchEvent(new Event('end'));
  expect(source.close).toHaveBeenCalledOnce();
});

it('creates at the root and opens a same-origin instance path', async () => {
  const fetch = vi.fn(async () => Response.json({ id: 'run-1' }));
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('EventSource', MockEventSource);

  const instance = await workflow('/').create({ params: {} });
  const stop = instance.subscribe(vi.fn());

  expect(fetch).toHaveBeenCalledWith(
    '/',
    expect.objectContaining({ method: 'POST' })
  );
  expect(MockEventSource.current.url).toBe('/run-1/events');
  stop();
});

it('stops observing an existing instance without another request', () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('EventSource', MockEventSource);
  const stop = videos.get('existing').subscribe(vi.fn());
  expect(MockEventSource.current.url).toBe('/videos/existing/events');
  stop();
  expect(MockEventSource.current.close).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['{', '{}', '{"eventId":-1,"type":"step_started","data":false}'])(
  'closes on invalid data %s',
  (data) => {
    vi.stubGlobal('EventSource', MockEventSource);
    const listener = vi.fn();
    const onError = vi.fn();
    videos.get('existing').subscribe(listener, { onError });
    const source = MockEventSource.current;
    source.onmessage?.(new MessageEvent('message', { data }));
    expect(listener).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(source.close).toHaveBeenCalledOnce();
  }
);

it('rejects invalid IDs, cursors and filters before connecting', () => {
  const source = vi.fn();
  vi.stubGlobal('EventSource', source);
  expect(() => videos.get('..')).toThrow('Invalid workflow instance ID');
  expect(() => videos.get('one/two')).toThrow('Invalid workflow instance ID');
  const instance = videos.get('video');
  expect(() => instance.subscribe(vi.fn(), { cursor: -1 })).toThrow(
    'Invalid workflow cursor'
  );
  expect(() => instance.subscribe(vi.fn(), { filter: [] })).toThrow(
    'Invalid workflow filter'
  );
  // @ts-expect-error Only native event types may be requested.
  expect(() => instance.subscribe(vi.fn(), { filter: ['all'] })).toThrow(
    'Invalid workflow filter'
  );
  expect(source).not.toHaveBeenCalled();
});

it.each([
  {
    response: Response.json({ id: '../other' }),
    message: 'Invalid workflow instance ID',
  },
  {
    response: new Response(null, { status: 403 }),
    message: 'Workflow creation failed (403)',
  },
])('rejects creation with $message', async ({ response, message }) => {
  vi.stubGlobal('fetch', async () => response);

  await expect(videos.create({ params: { videoId: 'v42' } })).rejects.toThrow(
    message
  );
});
