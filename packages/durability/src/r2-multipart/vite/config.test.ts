import { describe, expect, it } from 'vitest';
import type { WorkerConfig } from '@cloudflare/vite-plugin';
import { unstable_defaultWranglerConfig } from 'wrangler';
import { configureUpload } from './config.js';

const options = { binding: 'UPLOADS', bucket: 'artifact-staging' };

function workerConfig(): WorkerConfig {
  return {
    ...structuredClone(unstable_defaultWranglerConfig),
    main: '/app/worker.ts',
  };
}

describe('R2 upload configuration', () => {
  it('adds declarative SQLite and R2 bindings without replacing application settings', () => {
    const config = workerConfig();
    config.vars = { APPLICATION: 'kept' };
    config.r2_buckets.push({ binding: 'IMAGES', bucket_name: 'images' });
    configureUpload(config, options);

    expect(config.durable_objects.bindings).toEqual([
      { name: 'UPLOADS', class_name: 'MultipartUpload' },
    ]);
    expect(config.r2_buckets).toEqual([
      { binding: 'IMAGES', bucket_name: 'images' },
      { binding: 'UPLOAD_BUCKET', bucket_name: 'artifact-staging' },
    ]);
    expect(config.exports).toEqual({
      MultipartUpload: { type: 'durable-object', storage: 'sqlite' },
    });
    expect(config.vars).toEqual({ APPLICATION: 'kept' });
    const first = structuredClone(config);
    configureUpload(config, options);
    expect(config).toEqual(first);
  });

  it('preserves explicit legacy history across later application migrations', () => {
    const config = workerConfig();
    config.migrations = [
      { tag: 'app-v1', new_sqlite_classes: ['App'] },
      { tag: 'uploads-v1', new_sqlite_classes: ['MultipartUpload'] },
      { tag: 'app-v2', new_sqlite_classes: ['Other'] },
    ];
    const history = structuredClone(config.migrations);
    configureUpload(config, options);
    expect(config.migrations).toEqual(history);
    expect(config.exports['MultipartUpload']).toBeUndefined();
  });

  it('refuses to insert a migration into application-owned history', () => {
    const config = workerConfig();
    config.migrations = [{ tag: 'v1', new_sqlite_classes: ['App'] }];
    const original = structuredClone(config);
    expect(() => configureUpload(config, options)).toThrow(
      'explicit new_sqlite_classes'
    );
    expect(config).toEqual(original);
  });

  it('rejects bucket conflicts and does not replace existing namespace bindings', () => {
    const config = workerConfig();
    config.r2_buckets.push({
      binding: 'UPLOAD_BUCKET',
      bucket_name: 'another-bucket',
    });
    expect(() => configureUpload(config, options)).toThrow(
      'UPLOAD_BUCKET conflicts'
    );
    config.r2_buckets = [];
    config.durable_objects.bindings.push({
      name: 'UPLOADS',
      class_name: 'Other',
    });
    expect(() => configureUpload(config, options)).toThrow('UPLOADS conflicts');
  });

  it('rejects collisions with non-R2 and non-DO bindings', () => {
    const config = workerConfig();
    config.vars = { UPLOADS: 'not a namespace' };
    expect(() => configureUpload(config, options)).toThrow('UPLOADS conflicts');
    config.vars = { UPLOAD_BUCKET: 'not a bucket' };
    expect(() => configureUpload(config, options)).toThrow(
      'UPLOAD_BUCKET conflicts'
    );
  });

  it('rejects remote development bucket access and cross-Worker namespaces', () => {
    const config = workerConfig();
    config.r2_buckets.push({
      binding: 'UPLOAD_BUCKET',
      bucket_name: options.bucket,
      remote: true,
    });
    expect(() => configureUpload(config, options)).toThrow(
      'remote development access'
    );
    config.r2_buckets = [];
    config.durable_objects.bindings.push({
      name: 'UPLOADS',
      class_name: 'MultipartUpload',
      script_name: 'other-worker',
    });
    expect(() => configureUpload(config, options)).toThrow('UPLOADS conflicts');
  });

  it('rejects incompatible class lifecycle changes', () => {
    const config = workerConfig();
    config.exports = {
      MultipartUpload: { type: 'durable-object', state: 'deleted' },
    };
    expect(() => configureUpload(config, options)).toThrow(
      'incompatible MultipartUpload'
    );
    config.exports = {};
    config.migrations = [{ tag: 'v1', new_classes: ['MultipartUpload'] }];
    expect(() => configureUpload(config, options)).toThrow(
      'unchanged local SQLite'
    );
    config.migrations = [
      {
        tag: 'v1',
        renamed_classes: [{ from: 'MultipartUpload', to: 'Changed' }],
      },
    ];
    expect(() => configureUpload(config, options)).toThrow(
      'unchanged local SQLite'
    );
  });

  it.each(['', 'BAD-NAME', 'UPLOAD_BUCKET'])(
    'rejects invalid namespace binding %s',
    (binding) => {
      expect(() =>
        configureUpload(workerConfig(), { ...options, binding })
      ).toThrow('namespace binding');
    }
  );

  it.each(['', 'ab', 'BadBucket', '-bucket', 'bucket-', 'a'.repeat(64)])(
    'rejects invalid bucket name %s',
    (bucket) => {
      expect(() =>
        configureUpload(workerConfig(), { ...options, bucket })
      ).toThrow('bucket name');
    }
  );
});
