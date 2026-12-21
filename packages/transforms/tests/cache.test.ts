import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { createTransformStub } from '../src/caller';
import { cachedCallUrl, parseCachedCall } from '../src/cache/call';
import {
  cachePlan,
  serveCached,
  workerCacheTier,
  type IsJson,
  type Json,
} from '../src/cache/index';
import {
  CacheEntry,
  decodeCacheEntry,
  encodeCacheEntry,
  toCacheEntry,
} from '../src/cache/entry';
import { toJson } from '../src/cache/json';
import { cacheControl } from '../src/cache/plan';
import { cacheDOPlan, type CacheDO } from './worker';

type Metadata = { id: number; tags: string[]; note?: string };

interface MetadataInterface {
  id: number;
}

class Account {
  async getMetadata(id: number): Promise<Metadata> {
    return { id, tags: [] };
  }

  async getInterface(id: number): Promise<MetadataInterface> {
    return { id };
  }

  async findMetadata(id: number, note?: string): Promise<Metadata | undefined> {
    return note === undefined ? undefined : { id, tags: [], note };
  }

  async getCreatedAt(): Promise<Date> {
    return new Date(0);
  }

  async setPlan(plan: string): Promise<void> {
    void plan;
  }

  async byDate(date: Date): Promise<string> {
    return date.toISOString();
  }

  getSync(): number {
    return 1;
  }
}

function assertPlanTypes() {
  cachePlan<Account>()({
    getMetadata: { location: { freshMs: 1_000, staleMs: 1_000 } },
    getInterface: { location: { freshMs: 1_000, staleMs: 1_000 } },
    findMetadata: { location: { freshMs: 1_000, staleMs: 1_000 } },
  });

  cachePlan<Account>()({
    // @ts-expect-error a Date result does not round-trip through JSON
    getCreatedAt: { location: { freshMs: 1_000, staleMs: 1_000 } },
  });

  cachePlan<Account>()({
    // @ts-expect-error a method that returns nothing has nothing to cache
    setPlan: { location: { freshMs: 1_000, staleMs: 1_000 } },
  });

  cachePlan<Account>()({
    // @ts-expect-error a Date argument does not round-trip through JSON
    byDate: { location: { freshMs: 1_000, staleMs: 1_000 } },
  });

  cachePlan<Account>()({
    // @ts-expect-error only async methods are cacheable
    getSync: { location: { freshMs: 1_000, staleMs: 1_000 } },
  });

  const isJson: IsJson<{ nested: { values: number[] } }> = true;
  const interfaceIsJson: IsJson<MetadataInterface> = true;
  const metadata: MetadataInterface = { id: 1 };
  // @ts-expect-error interfaces are not assignable to Json, which IsJson accepts
  const interfaceAsJson: Json = metadata;
  const isNotJson: IsJson<{ callback: () => void }> = false;

  void isJson;
  void interfaceIsJson;
  void interfaceAsJson;
  void isNotJson;
}

void assertPlanTypes;

describe('cachePlan', () => {
  it('rejects windows that the Workers cache cannot follow', () => {
    const plan = cachePlan<Account>();

    expect(() =>
      plan({ getMetadata: { location: { freshMs: 500, staleMs: 1_000 } } })
    ).toThrow(RangeError);
    expect(() =>
      plan({ getMetadata: { location: { freshMs: 2_000, staleMs: 1_000 } } })
    ).toThrow('location.staleMs of getMetadata');
    expect(() =>
      plan({ getMetadata: { memory: { freshMs: 2_000, staleMs: 1_000 } } })
    ).toThrow('memory.staleMs of getMetadata');
    expect(() =>
      plan({
        getMetadata: {
          location: { freshMs: 1_000, staleMs: 1_000 },
          staleIfErrorMs: Number.NaN,
        },
      })
    ).toThrow('staleIfErrorMs of getMetadata');
    expect(() => cachePlan<Account>({ version: 0 })).toThrow(RangeError);
  });

  it('builds Cache-Control from the location windows', () => {
    expect(
      cacheControl({ freshMs: 60_000, staleMs: 86_400_000 }, 3_600_500)
    ).toBe(
      'public, max-age=60, stale-while-revalidate=86340, stale-if-error=3600'
    );
    expect(cacheControl({ freshMs: 1_000, staleMs: 1_000 }, null)).toBe(
      'public, max-age=1, stale-while-revalidate=0, stale-if-error=1'
    );
    expect(cacheControl({ freshMs: 1_000, staleMs: 5_000 }, 0)).toBe(
      'public, max-age=1, stale-while-revalidate=4, stale-if-error=0'
    );
  });
});

describe('cache JSON', () => {
  it('drops undefined properties and rejects values JSON cannot hold', () => {
    expect(toJson({ a: 1, b: undefined, c: [null, 'x'] }, 'value')).toEqual({
      a: 1,
      c: [null, 'x'],
    });
    expect(() => toJson({ at: new Date(0) }, 'value')).toThrow(
      'value.at is not a JSON value'
    );
    expect(() => toJson([1, undefined], 'value')).toThrow('value[1]');
    expect(() => toJson(Number.POSITIVE_INFINITY, 'value')).toThrow(TypeError);
    expect(() => toJson(new Map(), 'value')).toThrow(TypeError);
  });

  it('round-trips entries, keeping undefined distinct from null', () => {
    const roundTrip = (value: unknown) =>
      decodeCacheEntry(
        encodeCacheEntry(new CacheEntry(toJson(value, 'value'), 7))
      );

    expect(roundTrip({ a: [1] })).toEqual(new CacheEntry({ a: [1] }, 7));
    expect(roundTrip(null)).toEqual(new CacheEntry(null, 7));
    expect(
      decodeCacheEntry(encodeCacheEntry(new CacheEntry(undefined, 7)))
    ).toEqual(new CacheEntry(undefined, 7));
    expect(() => decodeCacheEntry('[]')).toThrow(TypeError);
    expect(() => decodeCacheEntry('{"value":1}')).toThrow('no load time');
  });

  it('stamps results from the target and keeps entries from other tiers', () => {
    const entry = new CacheEntry('cached', 7);

    expect(toCacheEntry(entry)).toBe(entry);
    expect(toCacheEntry({ a: 1 }).loadedAt).toBeGreaterThan(7);
    expect(() => toCacheEntry(new Date(0))).toThrow(TypeError);
  });
});

describe('cached call URLs', () => {
  it('encodes arguments with sorted keys', () => {
    const call = {
      planVersion: 2,
      instance: '_',
      method: 'find',
      args: [{ b: 1, a: [{ d: 1, c: 2 }] }],
    };

    const reordered = {
      ...call,
      args: [{ a: [{ c: 2, d: 1 }], b: 1 }],
    };

    expect(cachedCallUrl(call)).toBe(cachedCallUrl(reordered));
    expect(parseCachedCall(cachedCallUrl(call))).toEqual(reordered);
  });

  it('rejects URLs it did not build', () => {
    expect(
      parseCachedCall('https://cache.invalid/v1/1/_/find')
    ).toBeUndefined();
    expect(
      parseCachedCall('https://cache.invalid/v2/1/_/find?args=[]')
    ).toBeUndefined();
    expect(
      parseCachedCall('https://cache.invalid/v1/1/_/find/extra?args=[]')
    ).toBeUndefined();
    expect(
      parseCachedCall('https://cache.invalid/v1/1/_/find?args={}')
    ).toBeUndefined();
    expect(
      parseCachedCall('https://cache.invalid/v1/1/_/find?args=%E0')
    ).toBeUndefined();
  });
});

describe('serveCached', () => {
  const id = () => env.CACHE_DO.idFromName('served').toString();

  const request = (url: string, method = 'GET') =>
    serveCached(new Request(url, { method }), cacheDOPlan, {
      namespace: env.CACHE_DO,
    });

  it('answers a planned method with Cache-Control from the plan', async () => {
    const response = await request(
      cachedCallUrl({
        planVersion: 1,
        instance: id(),
        method: 'countRead',
        args: ['a'],
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=60, stale-while-revalidate=60, stale-if-error=120'
    );
    expect(decodeCacheEntry(await response.text()).value).toEqual({
      key: 'a',
      reads: 1,
    });
  });

  it('answers everything else with no-store', async () => {
    const planned = (method: string, planVersion = 1, instance = id()) =>
      cachedCallUrl({ planVersion, instance, method, args: ['a'] });

    const responses = await Promise.all([
      request(planned('countRead'), 'POST'),
      request('https://cache.invalid/other'),
      request(planned('countRead', 2)),
      request(planned('setReadCount')),
      request(planned('countRead', 1, 'not-an-id')),
      request(planned('failRead')),
    ]);

    expect(responses.map((response) => response.status)).toEqual([
      405, 400, 400, 404, 400, 503,
    ]);

    for (const response of responses) {
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('only serves methods with location windows', async () => {
    const memoryOnly = cachePlan<CacheDO>()({
      countRead: { memory: { freshMs: 1_000, staleMs: 1_000 } },
    });

    const response = await serveCached(
      new Request(
        cachedCallUrl({
          planVersion: 1,
          instance: id(),
          method: 'countRead',
          args: ['a'],
        })
      ),
      memoryOnly,
      { namespace: env.CACHE_DO }
    );

    expect(response.status).toBe(404);
  });

  it('reports a target that throws', async () => {
    const errors: unknown[] = [];

    const response = await serveCached(
      new Request(
        cachedCallUrl({
          planVersion: 1,
          instance: id(),
          method: 'failRead',
          args: ['k'],
        })
      ),
      cacheDOPlan,
      {
        namespace: env.CACHE_DO,
        onError: (error) => errors.push(error),
      }
    );

    expect(response.status).toBe(503);
    expect(errors).toEqual([
      expect.objectContaining({ message: 'No value for k' }),
    ]);
  });

  it('calls targets that are not Durable Objects without an instance', async () => {
    const plan = cachePlan<Account>()({
      getMetadata: { location: { freshMs: 1_000, staleMs: 1_000 } },
    });

    const url = (instance: string) =>
      cachedCallUrl({
        planVersion: 1,
        instance,
        method: 'getMetadata',
        args: [7],
      });

    const served = await serveCached(new Request(url('_')), plan, {
      target: new Account(),
    });

    const addressed = await serveCached(new Request(url(id())), plan, {
      target: new Account(),
    });

    expect(decodeCacheEntry(await served.text()).value).toEqual({
      id: 7,
      tags: [],
    });
    expect(addressed.status).toBe(400);
  });

  it('preserves the options object as receiver for onError and onRead', async () => {
    const plan = cachePlan<Account>()({
      getMetadata: { location: { freshMs: 1_000, staleMs: 1_000 } },
    });

    class FailingAccount extends Account {
      override async getMetadata(): Promise<Metadata> {
        throw new Error('boom');
      }
    }

    const onError = vi.fn();
    const serveOptions = { target: new FailingAccount(), onError };

    const failedResponse = await serveCached(
      new Request(
        cachedCallUrl({
          planVersion: 1,
          instance: '_',
          method: 'getMetadata',
          args: [1],
        })
      ),
      plan,
      serveOptions
    );

    expect(failedResponse.status).toBe(503);
    expect(onError.mock.contexts).toEqual([serveOptions]);

    const onRead = vi.fn();

    const tierOptions = {
      binding: () => env.CACHE_READS,
      onRead,
    };

    const stub = createTransformStub(new Account()).with(
      workerCacheTier(plan, tierOptions)
    );

    await stub.getMetadata(7);
    expect(onRead.mock.contexts).toEqual([tierOptions]);
  });
});
