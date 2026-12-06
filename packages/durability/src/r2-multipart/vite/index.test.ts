import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuilder, createServer } from 'vite';
import { cloudflare } from '@cloudflare/vite-plugin';
import { experimental_generateTypes } from 'wrangler';
import { r2Upload } from './index.js';

const fixtures: string[] = [];

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true }))
  );
  delete process.env['CLOUDFLARE_VITE_BUILD'];
});

async function fixture(
  source = `export default { fetch() { return new Response('application'); } };`
) {
  const root = await mkdtemp(
    fileURLToPath(new URL('../../../.upload-vite-', import.meta.url))
  );

  fixtures.push(root);
  const configPath = join(root, 'wrangler.jsonc');

  const config = {
    name: 'upload-fixture',
    main: './worker.ts',
    compatibility_date: '2026-07-07',
    workers_dev: false,
    vars: { APPLICATION: 'kept' },
    r2_buckets: [{ binding: 'IMAGES', bucket_name: 'images' }],
  };

  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(root, 'worker.ts'), source);

  return { root, configPath, source, config };
}

describe('R2 upload Vite plugin', () => {
  it('builds a deployable Worker and generated config without changing source files', async () => {
    const { root, configPath, source, config } = await fixture();

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        r2Upload(
          { binding: 'UPLOADS', bucket: 'artifact-staging' },
          { configPath, remoteBindings: false, persistState: false }
        ),
      ],
    });

    await builder.buildApp();
    const files = await readdir(join(root, 'dist'), { recursive: true });
    const generatedPath = files.find((path) => path.endsWith('wrangler.json'));
    expect(generatedPath).toBeDefined();

    const generated = JSON.parse(
      await readFile(join(root, 'dist', generatedPath!), 'utf8')
    );

    expect(generated.durable_objects.bindings).toContainEqual({
      name: 'UPLOADS',
      class_name: 'MultipartUpload',
    });
    expect(generated.r2_buckets).toContainEqual({
      binding: 'UPLOAD_BUCKET',
      bucket_name: 'artifact-staging',
    });
    expect(generated.r2_buckets).toContainEqual({
      binding: 'IMAGES',
      bucket_name: 'images',
    });
    expect(generated.exports.MultipartUpload).toEqual({
      type: 'durable-object',
      storage: 'sqlite',
    });
    expect(generated.vars).toMatchObject({ APPLICATION: 'kept' });
    expect(generated.workers_dev).toBe(false);
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(config);
    expect(await readFile(join(root, 'worker.ts'), 'utf8')).toBe(source);
    const bundlePath = files.find((path) => path.endsWith('/index.js'));
    expect(bundlePath).toBeDefined();
    expect(await readFile(join(root, 'dist', bundlePath!), 'utf8')).toContain(
      'MultipartUpload'
    );

    const types = await experimental_generateTypes({
      config: join(root, 'dist', generatedPath!),
      includeRuntime: false,
      path: join(root, 'worker-configuration.d.ts'),
    });

    expect(types.env).toContain('UPLOADS: DurableObjectNamespace');
    expect(types.env).toContain('UPLOAD_BUCKET: R2Bucket');
  }, 30_000);

  it.each([
    'export class MultipartUpload {}; export default {};',
    'export const MultipartUpload = {}; export default {};',
    'const other = {}; export { other as MultipartUpload }; export default {};',
  ])(
    'fails rather than shadowing a reserved application export',
    async (source) => {
      const { root, configPath } = await fixture(source);

      const builder = await createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          r2Upload(
            { binding: 'UPLOADS', bucket: 'artifact-staging' },
            { configPath, remoteBindings: false }
          ),
        ],
      });

      await expect(builder.buildApp()).rejects.toThrow(
        'owns the MultipartUpload export'
      );
    }
  );

  it('rejects a second Cloudflare plugin instead of duplicating configuration', async () => {
    const { root, configPath } = await fixture();

    await expect(
      createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          r2Upload(
            { binding: 'UPLOADS', bucket: 'artifact-staging' },
            { configPath, remoteBindings: false }
          ),
          cloudflare({ configPath, remoteBindings: false }),
        ],
      })
    ).rejects.toThrow('already includes the Cloudflare Vite plugin');
  });

  it('uses the selected Cloudflare environment before adding upload bindings', async () => {
    const { root, configPath, config } = await fixture();

    const production = {
      ...config,
      env: {
        production: {
          name: 'upload-production',
          vars: { APPLICATION: 'production' },
        },
      },
    };

    await writeFile(configPath, JSON.stringify(production));
    await writeFile(
      join(root, '.env.production'),
      'CLOUDFLARE_ENV=production\n'
    );
    const previousEnvironment = process.env['CLOUDFLARE_ENV'];

    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        mode: 'production',
        logLevel: 'silent',
        plugins: [
          r2Upload(
            { binding: 'UPLOADS', bucket: 'production-artifacts' },
            { configPath, remoteBindings: false }
          ),
        ],
      });

      await builder.buildApp();
      const files = await readdir(join(root, 'dist'), { recursive: true });
      const output = files.find((path) => path.endsWith('wrangler.json'));
      expect(output).toBeDefined();

      const generated = JSON.parse(
        await readFile(join(root, 'dist', output!), 'utf8')
      );

      expect(generated.name).toBe('upload-production');
      expect(generated.vars.APPLICATION).toBe('production');
      expect(generated.r2_buckets).toContainEqual({
        binding: 'UPLOAD_BUCKET',
        bucket_name: 'production-artifacts',
      });
      expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(
        production
      );
    } finally {
      if (previousEnvironment === undefined) {
        delete process.env['CLOUDFLARE_ENV'];
      } else {
        process.env['CLOUDFLARE_ENV'] = previousEnvironment;
      }
    }
  });

  it('runs the generated upload export in local Vite development', async () => {
    const { root, configPath } = await fixture(`
      export default {
        async fetch(request, env) {
          const upload = env.UPLOADS.getByName('test-upload');
          const plan = await upload.setup({ key: 'staging/test', size: 2 });
          await upload.uploadPart(1, new Blob([new Uint8Array([7, 8])]).stream());
          const receipt = await upload.complete();
          return Response.json({ plan, receipt, application: env.APPLICATION });
        }
      };
    `);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        r2Upload(
          { binding: 'UPLOADS', bucket: 'artifact-staging' },
          {
            configPath,
            remoteBindings: false,
            persistState: false,
            inspectorPort: false,
          }
        ),
      ],
    });

    try {
      await server.listen();
      const address = server.resolvedUrls?.local[0];
      expect(address).toBeDefined();
      const response = await fetch(address!);
      expect(response.status).toBe(200);
      const upload = await response.json();
      expect(upload).toMatchObject({
        plan: { key: 'staging/test', size: 2, maxConcurrentParts: 3 },
        receipt: { key: 'staging/test', size: 2, etag: expect.any(String) },
        application: 'kept',
      });
    } finally {
      await server.close();
    }
  }, 30_000);
});
