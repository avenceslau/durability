import { setImmediate } from 'node:timers/promises';
import { workflowEvents } from 'durability/experimental/workflows';
import type { NativeEvent } from './events.js';
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const endpoint = 'https://example.com/videos/123/events';

const metadata = { instanceId: 'video', timestamp: 0 };

const retained = {
  ...metadata,
  type: 'step_completed',
  eventId: 7,
  stepName: 'encode',
  output: 'private',
} as const;

const done = { done: true, value: undefined } as const;
const endFrame = 'event: end\ndata: {}\n\n';
const events = workflowEvents(() => ({ type: 'public' }));

type SubscriptionRead = IteratorResult<NativeEvent, void>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });

  return { promise, resolve, reject };
}

function streamReader(response: Response) {
  assert.isNotNull(response.body);

  return response.body.getReader();
}

function mockInstance() {
  const dispose = vi.fn();
  const next = vi.fn<() => Promise<SubscriptionRead>>().mockResolvedValue(done);
  const subscribe = vi.fn(async () => ({ next, [Symbol.dispose]: dispose }));

  return {
    subscribe,
    next,
    dispose,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  const timers = vi.getTimerCount();
  vi.restoreAllMocks();
  vi.useRealTimers();

  if (timers > 0) {
    throw new Error('The stream left a timer running');
  }
});

it('pulls retained then live events on demand, framing only projected data', async () => {
  const instance = mockInstance();
  const live = deferred<SubscriptionRead>();
  instance.next
    .mockResolvedValueOnce({ done: false, value: retained })
    .mockReturnValueOnce(live.promise);

  const request = new Request(`${endpoint}?cursor=1&filter=step_completed`, {
    headers: { 'Last-Event-ID': '6' },
  });

  const video = workflowEvents((event) =>
    event.type === 'step_completed'
      ? { type: 'finished', step: event.stepName }
      : { type: 'ready', title: 'done\r\n\nid: 9' }
  );

  const response = video.stream(request, instance);

  expect(response.headers.get('Content-Type')).toContain('text/event-stream');
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  const reader = streamReader(response);
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe(
    'id: 7\ndata: {"type":"finished","step":"encode"}\n\n'
  );
  expect(instance.subscribe).toHaveBeenCalledWith({
    cursor: 6,
  });
  expect(instance.next).toHaveBeenCalledTimes(1);
  const pending = reader.read();
  live.resolve({
    done: false,
    value: { ...metadata, eventId: 8, type: 'workflow_completed' },
  });
  expect(decoder.decode((await pending).value)).toBe(
    'id: 8\ndata: {"type":"ready","title":"done\\r\\n\\nid: 9"}\n\n'
  );
  expect(decoder.decode((await reader.read()).value)).toBe(endFrame);
  expect((await reader.read()).done).toBe(true);
  expect(instance.dispose).toHaveBeenCalledTimes(1);
});

it('resumes after cursor zero and signals completion', async () => {
  const instance = mockInstance();
  const response = events.stream(new Request(`${endpoint}?cursor=0`), instance);
  expect(await response.text()).toBe(endFrame);
  expect(instance.subscribe).toHaveBeenCalledWith({ cursor: 0 });
  expect(instance.dispose).toHaveBeenCalledTimes(1);
});

it.each(['workflow_errored', 'workflow_terminated'] as const)(
  'can hide %s entirely',
  async (type) => {
    const instance = mockInstance();
    instance.next.mockResolvedValueOnce({
      done: false,
      value: {
        ...metadata,
        eventId: 10,
        type,
        error: { name: 'Error', message: 'private' },
      },
    });

    const hidden = workflowEvents(() => null);
    const response = hidden.stream(new Request(endpoint), instance);

    expect(await response.text()).toBe(endFrame);
    expect(instance.dispose).toHaveBeenCalledTimes(1);
  }
);

it.each([
  'cursor=',
  'cursor=-1',
  'cursor=07',
  'cursor=1.5',
  'cursor=1e2',
  'cursor=9007199254740992',
  'cursor=1&cursor=2',
])('rejects %s before subscribing', (query) => {
  const instance = mockInstance();
  const response = events.stream(new Request(`${endpoint}?${query}`), instance);

  expect(response.status).toBe(400);
  expect(instance.subscribe).not.toHaveBeenCalled();
});

it('never falls back to the initial cursor on a malformed Last-Event-ID', () => {
  const request = new Request(`${endpoint}?cursor=3`, {
    headers: { 'Last-Event-ID': 'bad' },
  });

  expect(events.stream(request, mockInstance()).status).toBe(400);
});

describe.each([
  {
    name: 'request abort',
    disconnect: (abort: AbortController) => abort.abort(),
  },
  {
    name: 'consumer cancel',
    disconnect: (
      _abort: AbortController,
      reader: ReadableStreamDefaultReader<Uint8Array>
    ) => reader.cancel(),
  },
])('on $name', ({ disconnect }) => {
  async function observe(
    instance: Pick<ReturnType<typeof mockInstance>, 'subscribe'>
  ) {
    const abort = new AbortController();
    const projection = vi.fn(() => null);
    const request = new Request(endpoint, { signal: abort.signal });

    const reader = streamReader(
      workflowEvents(projection).stream(request, instance)
    );

    const read = reader.read();
    await setImmediate();

    return {
      projection,
      read,
      abort,
      reader,
    };
  }

  it.each([
    {
      outcome: 'returns an event',
      result: { done: false, value: retained } as const,
    },
    { outcome: 'finishes', result: done },
    { outcome: 'fails', result: new Error('private') },
  ])(
    'disposes at once and writes nothing when a pending next() $outcome',
    async ({ result }) => {
      const instance = mockInstance();
      const next = deferred<SubscriptionRead>();
      instance.next.mockReturnValue(next.promise);
      const observation = await observe(instance);
      expect(instance.next).toHaveBeenCalledOnce();

      await disconnect(observation.abort, observation.reader);

      expect(instance.dispose).toHaveBeenCalledOnce();
      expect((await observation.read).done).toBe(true);

      const controller = ReadableStreamDefaultController.prototype;
      const enqueue = vi.spyOn(controller, 'enqueue');
      const close = vi.spyOn(controller, 'close');

      if (result instanceof Error) {
        next.reject(result);
      } else {
        next.resolve(result);
      }

      await setImmediate();

      expect(observation.projection).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(instance.dispose).toHaveBeenCalledOnce();
    }
  );

  it.each(['opens', 'rejects'])(
    'handles subscribe() that %s after disconnect',
    async (outcome) => {
      const instance = mockInstance();

      const opening =
        deferred<Awaited<ReturnType<typeof instance.subscribe>>>();

      instance.subscribe.mockReturnValue(opening.promise);
      const observation = await observe(instance);
      expect(instance.subscribe).toHaveBeenCalledOnce();

      await disconnect(observation.abort, observation.reader);
      expect((await observation.read).done).toBe(true);

      if (outcome === 'opens') {
        opening.resolve({
          next: instance.next,
          [Symbol.dispose]: instance.dispose,
        });
      } else {
        opening.reject(new Error('private'));
      }

      await setImmediate();
      expect(instance.next).not.toHaveBeenCalled();
      expect(instance.dispose).toHaveBeenCalledTimes(
        outcome === 'opens' ? 1 : 0
      );
    }
  );
});

it('does not close the stream again when the request aborts after completion', async () => {
  const instance = mockInstance();
  const abort = new AbortController();
  const request = new Request(endpoint, { signal: abort.signal });
  const response = events.stream(request, instance);
  expect(await response.text()).toBe(endFrame);

  const close = vi.spyOn(ReadableStreamDefaultController.prototype, 'close');
  abort.abort();

  expect(close).not.toHaveBeenCalled();
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('writes idle comments only on demand without overlapping RPC reads', async () => {
  const instance = mockInstance();
  const pending = deferred<SubscriptionRead>();
  instance.next.mockReturnValue(pending.promise);

  const response = events.stream(new Request(endpoint), instance);

  const reader = streamReader(response);
  const read = reader.read();
  await vi.advanceTimersByTimeAsync(15_000);

  expect(new TextDecoder().decode((await read).value)).toBe(': keep-alive\n\n');
  expect(vi.getTimerCount()).toBe(0);
  const next = reader.read();
  await vi.advanceTimersByTimeAsync(1);
  expect(instance.next).toHaveBeenCalledTimes(1);

  pending.resolve({ done: false, value: retained });
  expect(new TextDecoder().decode((await next).value)).toContain('id: 7\n');
  expect(vi.getTimerCount()).toBe(0);
  await reader.cancel();
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('does not open a subscription for a disconnected request', async () => {
  const instance = mockInstance();
  const abort = new AbortController();
  abort.abort();
  const request = new Request(endpoint, { signal: abort.signal });

  expect(await events.stream(request, instance).text()).toBe('');
  expect(instance.subscribe).not.toHaveBeenCalled();
});

it('does not expose subscription failures as public events', async () => {
  const instance = mockInstance();
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  instance.subscribe.mockRejectedValue(new Error('private'));

  const response = events.stream(new Request(endpoint), instance);

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'durability.workflow_events.stream_failed',
      error: expect.objectContaining({ message: 'private' }),
    })
  );
  expect(instance.next).not.toHaveBeenCalled();
});

it('disposes without projecting when next() fails', async () => {
  const instance = mockInstance();
  instance.next.mockRejectedValue(new Error('private'));
  const projection = vi.fn(() => null);

  const response = workflowEvents(projection).stream(
    new Request(endpoint),
    instance
  );

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(instance.next).toHaveBeenCalledOnce();
  expect(projection).not.toHaveBeenCalled();
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it.each([NaN, Infinity, -Infinity])(
  'rejects nested %s instead of sending null',
  async (value) => {
    const instance = mockInstance();
    instance.next.mockResolvedValueOnce({ done: false, value: retained });

    const progress = workflowEvents(() => ({
      type: 'progress',
      samples: [{ value }],
    }));

    const response = progress.stream(new Request(endpoint), instance);

    await expect(response.text()).rejects.toThrow(
      'Workflow observation failed'
    );
    expect(instance.dispose).toHaveBeenCalledOnce();
  }
);

it('disposes when projecting a retained event fails', async () => {
  const instance = mockInstance();
  instance.next.mockResolvedValueOnce({ done: false, value: retained });

  const projection = vi.fn(() => {
    throw new Error('private');
  });

  const response = workflowEvents(projection).stream(
    new Request(endpoint),
    instance
  );

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(projection).toHaveBeenCalledWith(retained);
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('still ends the body when disposing the subscription fails', async () => {
  const instance = mockInstance();
  instance.dispose.mockImplementation(() => {
    throw new Error('private');
  });

  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const response = events.stream(new Request(endpoint), instance);
  expect(await response.text()).toBe(endFrame);
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: 'durability.workflow_events.dispose_failed',
      error: expect.objectContaining({ message: 'private' }),
    })
  );

  instance.next.mockRejectedValue(new Error('private'));
  const failed = events.stream(new Request(endpoint), instance);
  await expect(failed.text()).rejects.toThrow('Workflow observation failed');
  expect(instance.dispose).toHaveBeenCalledTimes(2);
});
