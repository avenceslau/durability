import { setImmediate } from 'node:timers/promises';
import { workflowEvents } from 'durability/experimental/workflows';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const endpoint = 'https://example.com/videos/123/events';

const retained = {
  type: 'step_completed',
  eventId: 7,
  stepName: 'encode',
  output: 'private',
} as const;

const done = { done: true, value: undefined } as const;
const endFrame = 'event: end\ndata: {}\n\n';
const project = () => 'public';

type NativeEvent = {
  eventId: number;
  type:
    | 'step_completed'
    | 'workflow_completed'
    | 'workflow_errored'
    | 'workflow_terminated';
  stepName?: string;
};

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

  const request = new Request(
    `${endpoint}?cursor=1&filter=step_completed&filter=workflow_completed`,
    {
      headers: { 'Last-Event-ID': '6' },
    }
  );

  const response = workflowEvents(request, instance, {
    project: (event) => event.stepName ?? 'done\r\n\nid: 9',
  });

  expect(response.headers.get('Content-Type')).toContain('text/event-stream');
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe(
    'id: 7\ndata: {"eventId":7,"type":"step_completed","data":"encode"}\n\n'
  );
  expect(instance.subscribe).toHaveBeenCalledWith({
    cursor: 6,
    filter: ['step_completed', 'workflow_completed'],
  });
  expect(instance.next).toHaveBeenCalledTimes(1);
  const pending = reader.read();
  live.resolve({
    done: false,
    value: { eventId: 8, type: 'workflow_completed' },
  });
  expect(decoder.decode((await pending).value)).toBe(
    'id: 8\ndata: {"eventId":8,"type":"workflow_completed","data":"done\\r\\n\\nid: 9"}\n\n'
  );
  expect(decoder.decode((await reader.read()).value)).toBe(endFrame);
  expect((await reader.read()).done).toBe(true);
  expect(instance.dispose).toHaveBeenCalledTimes(1);
});

it('signals completion even if the native filter excludes the terminal event', async () => {
  const instance = mockInstance();
  const request = new Request(`${endpoint}?cursor=0&filter=step_completed`);
  const response = workflowEvents(request, instance, { project });
  expect(await response.text()).toBe(endFrame);
  expect(instance.subscribe).toHaveBeenCalledWith({
    cursor: 0,
    filter: ['step_completed'],
  });
  expect(instance.dispose).toHaveBeenCalledTimes(1);
});

it.each(['workflow_errored', 'workflow_terminated'] as const)(
  'can hide %s entirely',
  async (type) => {
    const instance = mockInstance();
    instance.next.mockResolvedValueOnce({
      done: false,
      value: { eventId: 10, type },
    });

    const response = workflowEvents(new Request(endpoint), instance, {
      project: () => null,
    });

    expect(await response.text()).toBe(endFrame);
    expect(instance.dispose).toHaveBeenCalledTimes(1);
  }
);

it.each([
  'cursor=',
  'cursor=-1',
  'cursor=1.5',
  'cursor=1e2',
  'cursor=9007199254740992',
  'cursor=1&cursor=2',
  'filter=',
  'filter=bad',
  'filter=step_started&filter=step_started',
])('rejects %s before subscribing', (query) => {
  const instance = mockInstance();

  const response = workflowEvents(
    new Request(`${endpoint}?${query}`),
    instance,
    { project }
  );

  expect(response.status).toBe(400);
  expect(instance.subscribe).not.toHaveBeenCalled();
});

it('never falls back to the initial cursor on a malformed Last-Event-ID', () => {
  const request = new Request(`${endpoint}?cursor=3`, {
    headers: { 'Last-Event-ID': 'bad' },
  });

  expect(workflowEvents(request, mockInstance(), { project }).status).toBe(400);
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
    const projection = vi.fn(project);
    const request = new Request(endpoint, { signal: abort.signal });

    const reader = workflowEvents(request, instance, {
      project: projection,
    }).body!.getReader();

    const read = reader.read();
    await setImmediate();

    return {
      projection,
      read,
      disconnect: () => disconnect(abort, reader),
    };
  }

  it.each([
    {
      outcome: 'returns an event',
      settle: (next: ReturnType<typeof deferred<SubscriptionRead>>) =>
        next.resolve({ done: false, value: retained }),
    },
    {
      outcome: 'finishes',
      settle: (next: ReturnType<typeof deferred<SubscriptionRead>>) =>
        next.resolve(done),
    },
    {
      outcome: 'fails',
      settle: (next: ReturnType<typeof deferred<SubscriptionRead>>) =>
        next.reject(new Error('private')),
    },
  ])(
    'disposes at once and writes nothing when a pending next() $outcome',
    async ({ settle }) => {
      const instance = mockInstance();
      const next = deferred<SubscriptionRead>();
      instance.next.mockReturnValue(next.promise);
      const observation = await observe(instance);
      expect(instance.next).toHaveBeenCalledOnce();

      await observation.disconnect();

      expect(instance.dispose).toHaveBeenCalledOnce();
      expect((await observation.read).done).toBe(true);

      const controller = ReadableStreamDefaultController.prototype;
      const enqueue = vi.spyOn(controller, 'enqueue');
      const close = vi.spyOn(controller, 'close');
      settle(next);
      await setImmediate();

      expect(observation.projection).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      expect(instance.dispose).toHaveBeenCalledOnce();
    }
  );

  it('disposes a subscription that opens afterwards without reading it', async () => {
    const instance = mockInstance();
    const subscription = await instance.subscribe();
    instance.subscribe.mockClear();
    const opening = deferred<typeof subscription>();
    instance.subscribe.mockReturnValue(opening.promise);
    const observation = await observe(instance);
    expect(instance.subscribe).toHaveBeenCalledOnce();

    await observation.disconnect();
    expect((await observation.read).done).toBe(true);
    opening.resolve(subscription);
    await setImmediate();

    expect(instance.dispose).toHaveBeenCalledOnce();
    expect(instance.next).not.toHaveBeenCalled();
  });

  it('ignores a subscribe() failure that arrives afterwards', async () => {
    const instance = mockInstance();
    const opening = deferred<Awaited<ReturnType<typeof instance.subscribe>>>();
    instance.subscribe.mockReturnValue(opening.promise);
    const observation = await observe(instance);
    expect(instance.subscribe).toHaveBeenCalledOnce();

    await observation.disconnect();
    expect((await observation.read).done).toBe(true);
    opening.reject(new Error('private'));
    await setImmediate();

    expect(instance.next).not.toHaveBeenCalled();
    expect(instance.dispose).not.toHaveBeenCalled();
  });
});

it('does not close the stream again when the request aborts after completion', async () => {
  const instance = mockInstance();
  const abort = new AbortController();
  const request = new Request(endpoint, { signal: abort.signal });
  const response = workflowEvents(request, instance, { project });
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

  const response = workflowEvents(new Request(endpoint), instance, {
    project,
  });

  const reader = response.body!.getReader();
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

  expect(await workflowEvents(request, instance, { project }).text()).toBe('');
  expect(instance.subscribe).not.toHaveBeenCalled();
});

it('does not expose subscription failures as public events', async () => {
  const instance = mockInstance();
  instance.subscribe.mockRejectedValue(new Error('private'));

  const response = workflowEvents(new Request(endpoint), instance, {
    project,
  });

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(instance.next).not.toHaveBeenCalled();
});

it('disposes without projecting when next() fails', async () => {
  const instance = mockInstance();
  instance.next.mockRejectedValue(new Error('private'));
  const projection = vi.fn(project);

  const response = workflowEvents(new Request(endpoint), instance, {
    project: projection,
  });

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(instance.next).toHaveBeenCalledOnce();
  expect(projection).not.toHaveBeenCalled();
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('disposes when projecting a retained event fails', async () => {
  const instance = mockInstance();
  instance.next.mockResolvedValueOnce({ done: false, value: retained });

  const projection = vi.fn(() => {
    throw new Error('private');
  });

  const response = workflowEvents(new Request(endpoint), instance, {
    project: projection,
  });

  await expect(response.text()).rejects.toThrow('Workflow observation failed');
  expect(projection).toHaveBeenCalledWith(retained);
  expect(instance.dispose).toHaveBeenCalledOnce();
});

it('still ends the body when disposing the subscription fails', async () => {
  const instance = mockInstance();
  instance.dispose.mockImplementation(() => {
    throw new Error('private');
  });

  const observe = () =>
    workflowEvents(new Request(endpoint), instance, { project }).text();

  expect(await observe()).toBe(endFrame);

  instance.next.mockRejectedValue(new Error('private'));
  await expect(observe()).rejects.toThrow('Workflow observation failed');
  expect(instance.dispose).toHaveBeenCalledTimes(2);
});
