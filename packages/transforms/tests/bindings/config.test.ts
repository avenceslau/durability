import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WorkerConfig } from '@cloudflare/vite-plugin';
import { unstable_defaultWranglerConfig } from 'wrangler';
import { configureBindings } from '../../src/vite/bindings/config.ts';
import type { BindingTransform } from '../../src/vite';

const uploads: BindingTransform = {
  bindingType: 'r2_bucket',
  module: 'example-upload',
  factory: 'withUploads',
  coordinator: {
    module: 'example-upload',
    export: 'Upload',
    binding: 'BUCKET',
  },
};

function config(): WorkerConfig {
  return {
    ...structuredClone(unstable_defaultWranglerConfig),
    main: '/app/worker.ts',
    r2_buckets: [{ binding: 'ARTIFACTS', bucket_name: 'artifacts' }],
  };
}

describe('binding transform configuration', () => {
  it('declares isolated coordinators without adding or replacing resource bindings', () => {
    const worker = config();
    worker.r2_buckets.push({ binding: 'IMAGES', bucket_name: 'images' });
    worker.vars = { APPLICATION: 'kept' };
    const resources = structuredClone(worker.r2_buckets);
    const transforms = { ARTIFACTS: uploads, IMAGES: uploads };
    const configured = configureBindings(worker, transforms);

    expect([...configured.values()].map(({ className }) => className)).toEqual([
      'DurabilityBinding_ARTIFACTS',
      'DurabilityBinding_IMAGES',
    ]);
    expect(worker.exports).toEqual({
      DurabilityBinding_ARTIFACTS: {
        type: 'durable-object',
        storage: 'sqlite',
      },
      DurabilityBinding_IMAGES: { type: 'durable-object', storage: 'sqlite' },
    });
    expect(worker.r2_buckets).toEqual(resources);
    expect(worker.vars).toEqual({ APPLICATION: 'kept' });
    const first = structuredClone(worker);
    configureBindings(worker, transforms);
    expect(worker).toEqual(first);
  });

  it('matches only resources of the requested type, including buckets added later', () => {
    const worker = config();
    worker.r2_buckets = [];
    worker.kv_namespaces = [{ binding: 'CACHE', id: 'cache' }];
    expect(configureBindings(worker, [uploads]).size).toBe(0);

    worker.r2_buckets.push({ binding: 'FILES', bucket_name: 'files' });
    expect([...configureBindings(worker, [uploads]).keys()]).toEqual(['FILES']);
  });

  it('rejects competing transforms for the same binding type', () => {
    const worker = config();
    expect(() => configureBindings(worker, [uploads, uploads])).toThrow(
      'Multiple transforms for r2_bucket'
    );
  });

  it('rejects unknown resources and incorrect binding kinds before mutation', () => {
    const worker = config();
    const original = structuredClone(worker);
    expect(() => configureBindings(worker, { MISSING: uploads })).toThrow(
      'existing r2_bucket'
    );
    expect(() =>
      configureBindings(worker, {
        ARTIFACTS: { ...uploads, bindingType: 'kv_namespace' },
      })
    ).toThrow('existing kv_namespace');
    expect(worker).toEqual(original);
  });

  it('rejects namespaces and plain values that the resource wrapper cannot extend', () => {
    const worker = config();
    worker.durable_objects.bindings.push({
      name: 'ACTORS',
      class_name: 'Actor',
    });
    worker.vars = { LABEL: 'plain value' };

    expect(() =>
      configureBindings(worker, {
        ACTORS: { ...uploads, bindingType: 'durable_object_namespace' },
      })
    ).toThrow('object resource');
    expect(() =>
      configureBindings(worker, {
        LABEL: { ...uploads, bindingType: 'plain_text' },
      })
    ).toThrow('object resource');
  });

  it('requires explicit legacy migrations and preserves their original order', () => {
    const worker = config();
    worker.migrations = [{ tag: 'app-v1', new_sqlite_classes: ['App'] }];
    expect(() => configureBindings(worker, { ARTIFACTS: uploads })).toThrow(
      'explicit new_sqlite_classes'
    );
    worker.migrations.push({
      tag: 'upload-v1',
      new_sqlite_classes: ['DurabilityBinding_ARTIFACTS'],
    });
    worker.migrations.push({ tag: 'app-v2', new_sqlite_classes: ['Other'] });
    const history = structuredClone(worker.migrations);
    configureBindings(worker, { ARTIFACTS: uploads });
    expect(worker.migrations).toEqual(history);
    expect(worker.exports['DurabilityBinding_ARTIFACTS']).toBeUndefined();
  });

  it('rejects a rename into a live coordinator without changing exports', () => {
    const worker = config();
    worker.exports = {
      PreviousUploads: {
        type: 'durable-object',
        state: 'renamed',
        renamed_to: 'DurabilityBinding_ARTIFACTS',
      },
      DurabilityBinding_ARTIFACTS: {
        type: 'durable-object',
        storage: 'sqlite',
      },
    };
    const original = structuredClone(worker.exports);

    expect(() => configureBindings(worker, [uploads])).toThrow(
      'rename into DurabilityBinding_ARTIFACTS'
    );
    expect(worker.exports).toEqual(original);
  });

  it('rejects incompatible coordinator lifecycle changes', () => {
    const worker = config();
    worker.exports = {
      DurabilityBinding_ARTIFACTS: { type: 'durable-object', state: 'deleted' },
    };
    expect(() => configureBindings(worker, { ARTIFACTS: uploads })).toThrow(
      'incompatible export'
    );
    worker.exports = {};
    worker.migrations = [
      { tag: 'v1', new_classes: ['DurabilityBinding_ARTIFACTS'] },
    ];
    expect(() => configureBindings(worker, { ARTIFACTS: uploads })).toThrow(
      'unchanged local SQLite'
    );
  });

  it('supports a custom extension with no state owner', () => {
    const worker = config();
    worker.migrations = [{ tag: 'v1', new_sqlite_classes: ['App'] }];

    const configured = configureBindings(worker, {
      ARTIFACTS: {
        bindingType: 'r2_bucket',
        module: './with-text.ts',
        factory: 'withText',
      },
    });

    expect(configured.get('ARTIFACTS')).toStrictEqual({
      name: 'ARTIFACTS',
      bindingType: 'r2_bucket',
      module: resolve('with-text.ts'),
      factory: 'withText',
      className: null,
      coordinator: null,
    });
    expect(worker.exports).toEqual({});
    expect(worker.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['App'] },
    ]);
  });
});
