import { describe, expect, expectTypeOf, it } from 'vitest';
import { createBindingStub, extendBinding, timeout } from '../../src';

class Storage {
  #content = new Map<string, string>();

  put(key: string, value: string) {
    this.#content.set(key, value);
  }

  get(key: string) {
    return this.#content.get(key) ?? null;
  }

  async read(key: string) {
    return this.get(key);
  }
}

describe('binding extensions', () => {
  it('preserves native receivers and synchronous methods', () => {
    const storage = new Storage();

    const extension = {
      prefix: 'data:',
      label(key: string) {
        return this.prefix + key;
      },
    };

    const extended = extendBinding(storage, extension);
    expectTypeOf(extended.get).returns.toEqualTypeOf<string | null>();
    expectTypeOf(extended.label).returns.toEqualTypeOf<string>();
    extended.put('key', 'stored');
    const detached = extended.get;

    expect(detached('key')).toBe('stored');
    expect(extended.label('key')).toBe('data:key');
    extended.prefix = 'changed:';
    expect(extended.label('key')).toBe('changed:key');
    expect(extension.prefix).toBe('changed:');
    expect('label' in extended).toBe(true);
    expect(storage.get('key')).toBe('stored');
    expect('label' in storage).toBe(false);
  });

  it('keeps new capabilities when caller transforms are added', async () => {
    const storage = new Storage();
    storage.put('key', 'stored');

    const binding = createBindingStub(storage, (original) =>
      extendBinding(original, {
        async text(key: string) {
          return original.get(key);
        },
      })
    );

    const timed = binding.with(timeout, 1000);

    expectTypeOf(timed.text).returns.toEqualTypeOf<Promise<string | null>>();
    expect(await timed.text('key')).toBe('stored');
    expect(await timed.read('key')).toBe('stored');
  });

  it('rejects attempts to shadow a native member', () => {
    expect(() =>
      extendBinding(new Storage(), { get: () => 'replacement' })
    ).toThrow('conflicts with existing member get');
  });
});
