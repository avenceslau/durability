import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuilder, createServer } from 'vite';
import { doTransforms } from '@durability/transforms/vite';
import { r2Uploads } from './index.js';
import ts from 'typescript';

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
  source = `import { DurableObject } from 'cloudflare:workers';\nexport class Existing extends DurableObject { ping() { return 'pong'; } }\n${source}`;
  const configPath = join(root, 'wrangler.jsonc');

  const config = {
    name: 'upload-fixture',
    main: './worker.ts',
    compatibility_date: '2026-07-07',
    workers_dev: false,
    vars: { APPLICATION: 'kept' },
    durable_objects: {
      bindings: [{ name: 'EXISTING', class_name: 'Existing' }],
    },
    exports: { Existing: { type: 'durable-object', storage: 'sqlite' } },
    r2_buckets: [
      { binding: 'ARTIFACTS', bucket_name: 'artifacts' },
      { binding: 'IMAGES', bucket_name: 'images' },
    ],
  };

  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(root, 'worker.ts'), source);

  return { root, configPath, source, config };
}

describe('R2 upload binding transform', () => {
  it('generates coordinator wiring and augmented binding types without editing the application', async () => {
    const { root, configPath, source, config } = await fixture();

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: { ARTIFACTS: r2Uploads },
          cloudflare: { remoteBindings: false, persistState: false },
        }),
      ],
    });

    await builder.buildApp();
    const files = await readdir(join(root, 'dist'), { recursive: true });
    const generatedPath = files.find((path) => path.endsWith('wrangler.json'));
    expect(generatedPath).toBeDefined();

    const generated = JSON.parse(
      await readFile(join(root, 'dist', generatedPath!), 'utf8')
    );

    expect(generated.r2_buckets).toEqual(config.r2_buckets);
    expect(generated.exports.DurabilityBinding_ARTIFACTS).toEqual({
      type: 'durable-object',
      storage: 'sqlite',
    });
    expect(generated.exports.DurabilityBinding_IMAGES).toBeUndefined();
    expect(generated.vars).toMatchObject({ APPLICATION: 'kept' });
    expect(generated.workers_dev).toBe(false);
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toEqual(config);
    expect(await readFile(join(root, 'worker.ts'), 'utf8')).toBe(source);

    const types = await readFile(
      join(root, 'do-transforms.generated.d.ts'),
      'utf8'
    );

    expect(types).toContain(
      'ARTIFACTS: TransformStub<ReturnType<typeof import("durability/r2/upload").withUploads>>'
    );
    expect(types).toContain('IMAGES: TransformStub<R2Bucket>');

    const consumer = join(root, 'consumer.ts');
    await writeFile(
      consumer,
      `
      declare const env: Env;
      env.ARTIFACTS.uploads.get('id').setup({ key: 'staging/id', size: 2 });
      env.ARTIFACTS.put('key', 'ordinary R2');
      env.EXISTING.getByName('actor').ping();
      // @ts-expect-error Upload IDs must be strings.
      env.ARTIFACTS.uploads.get(123);
      // @ts-expect-error Only the configured bucket has uploads.
      env.IMAGES.uploads.get('id');
    `
    );

    const program = ts.createProgram(
      [consumer, join(root, 'do-transforms.generated.d.ts')],
      {
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        types: ['@cloudflare/workers-types'],
      }
    );

    expect(
      ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
        )
    ).toEqual([]);
  }, 30_000);

  it.each([
    'export class DurabilityBinding_ARTIFACTS {}; export default {};',
    'export const DurabilityBinding_ARTIFACTS = {}; export default {};',
    'const custom = {}; export { custom as DurabilityBinding_ARTIFACTS }; export default {};',
  ])('rejects a conflicting application export', async (source) => {
    const { root, configPath } = await fixture(source);

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: { ARTIFACTS: r2Uploads },
          cloudflare: { remoteBindings: false },
        }),
      ],
    });

    await expect(builder.buildApp()).rejects.toThrow(
      'conflicts with a generated binding coordinator'
    );
  });

  it('rejects installing the transforms plugin twice', async () => {
    const { root, configPath } = await fixture();

    await expect(
      createBuilder({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          doTransforms({
            wrangler: configPath,
            bindings: { ARTIFACTS: r2Uploads },
            cloudflare: { remoteBindings: false },
          }),
          doTransforms({ wrangler: configPath, types: false }),
        ],
      })
    ).rejects.toThrow('use doTransforms once');
  });

  it('preserves the selected environment bucket rather than adding a second bucket', async () => {
    const { root, configPath, config } = await fixture();

    const production = {
      ...config,
      env: {
        production: {
          name: 'upload-production',
          r2_buckets: [
            { binding: 'ARTIFACTS', bucket_name: 'production-artifacts' },
          ],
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
          doTransforms({
            wrangler: configPath,
            bindings: { ARTIFACTS: r2Uploads },
            cloudflare: { remoteBindings: false },
          }),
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
      expect(generated.r2_buckets).toEqual(
        production.env.production.r2_buckets
      );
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

  it('isolates upload IDs by bucket and preserves native methods, aliases, and caller transforms', async () => {
    const { root, configPath } = await fixture(`
      import { timeout } from '@durability/transforms';
      export default {
        async fetch(request, env) {
          const bucket = env.ARTIFACTS.with(timeout, 5000);
          const { IMAGES: images } = env;
          const first = bucket.uploads.get('same-upload-id');
          const second = images.uploads.get('same-upload-id');
          await first.setup({ key: 'staging/same-key', size: 2 });
          await second.setup({ key: 'staging/same-key', size: 2 });
          await first.uploadPart(1, new Blob([new Uint8Array([7, 8])]).stream());
          await second.uploadPart(1, new Blob([new Uint8Array([9, 10])]).stream());
          await Promise.all([first.complete(), second.complete()]);
          await bucket.put('ordinary', 'native methods still work');
          const plain = await bucket.get('ordinary');
          const one = await bucket.get('staging/same-key');
          const two = await images.get('staging/same-key');
          return Response.json({
            first: [...new Uint8Array(await one.arrayBuffer())],
            second: [...new Uint8Array(await two.arrayBuffer())],
            ordinary: await plain.text(),
          });
        }
      };
    `);

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: { ARTIFACTS: r2Uploads, IMAGES: r2Uploads },
          cloudflare: {
            remoteBindings: false,
            persistState: false,
            inspectorPort: false,
          },
        }),
      ],
    });

    try {
      await server.listen();
      const address = server.resolvedUrls?.local[0];
      expect(address).toBeDefined();
      const response = await fetch(address!);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        first: [7, 8],
        second: [9, 10],
        ordinary: 'native methods still work',
      });
    } finally {
      await server.close();
    }
  }, 30_000);

  it('does not apply an entry Worker transform to an auxiliary Worker bucket with the same name', async () => {
    const { root, configPath, config } = await fixture(`
      export default { fetch(request, env) { return env.AUX.fetch(request); } };
    `);

    await writeFile(
      configPath,
      JSON.stringify({
        ...config,
        services: [{ binding: 'AUX', service: 'upload-aux' }],
      })
    );
    const auxiliaryPath = join(root, 'auxiliary.json');
    await writeFile(
      auxiliaryPath,
      JSON.stringify({
        name: 'upload-aux',
        main: './auxiliary.ts',
        compatibility_date: '2026-07-07',
        r2_buckets: [
          { binding: 'ARTIFACTS', bucket_name: 'auxiliary-artifacts' },
        ],
      })
    );
    await writeFile(
      join(root, 'auxiliary.ts'),
      `
      export default { fetch(request, env) {
        return Response.json({ extended: 'uploads' in env.ARTIFACTS });
      } };
    `
    );

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: { ARTIFACTS: r2Uploads },
          cloudflare: {
            remoteBindings: false,
            persistState: false,
            inspectorPort: false,
            auxiliaryWorkers: [{ configPath: auxiliaryPath }],
          },
        }),
      ],
    });

    try {
      await server.listen();
      const response = await fetch(server.resolvedUrls!.local[0]!);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ extended: false });
    } finally {
      await server.close();
    }
  }, 30_000);

  it('passes an initialized upload capability through a private WorkerEntrypoint', async () => {
    const example = fileURLToPath(
      new URL('../../../../../examples/r2-multipart/worker.ts', import.meta.url)
    );

    const { root, configPath, config } = await fixture(`
      export { default as ArtifactService } from ${JSON.stringify(example)};
      export default { async fetch(request, env) {
        const response = await env.CALLER.fetch(request);
        const file = await env.ARTIFACTS.get('staging/rpc-upload');
        return Response.json({
          result: await response.json(),
          bytes: [...new Uint8Array(await file.arrayBuffer())],
        });
      } };
    `);

    await writeFile(
      configPath,
      JSON.stringify({
        ...config,
        services: [{ binding: 'CALLER', service: 'upload-caller' }],
      })
    );
    const callerPath = join(root, 'caller.json');
    await writeFile(
      callerPath,
      JSON.stringify({
        name: 'upload-caller',
        main: './caller.ts',
        compatibility_date: '2026-07-07',
        services: [
          {
            binding: 'ARTIFACT_SERVICE',
            service: 'upload-fixture',
            entrypoint: 'ArtifactService',
          },
        ],
      })
    );
    await writeFile(
      join(root, 'caller.ts'),
      `
      export default { async fetch(request, env) {
        const upload = await env.ARTIFACT_SERVICE.openUpload('rpc-upload', 2);
        const initial = await upload.status();
        await upload.uploadPart(1, new Blob([new Uint8Array([5, 6])]).stream());
        const receipt = await upload.complete();
        const resumed = await env.ARTIFACT_SERVICE.openUpload('rpc-upload', 2);
        const repeated = await resumed.complete();
        return Response.json({
          initial: initial.status,
          receipt,
          sameEtag: repeated.etag === receipt.etag,
          hasBucket: 'ARTIFACTS' in env,
        });
      } };
    `
    );

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: { ARTIFACTS: r2Uploads },
          cloudflare: {
            remoteBindings: false,
            persistState: false,
            inspectorPort: false,
            auxiliaryWorkers: [{ configPath: callerPath }],
          },
        }),
      ],
    });

    try {
      await server.listen();
      const response = await fetch(server.resolvedUrls!.local[0]!);
      expect(response.status).toBe(200);
      const outcome = await response.json();
      expect(outcome).toMatchObject({
        result: {
          initial: 'uploading',
          receipt: {
            key: 'staging/rpc-upload',
            size: 2,
            etag: expect.any(String),
          },
          sameEtag: true,
          hasBucket: false,
        },
        bytes: [5, 6],
      });
    } finally {
      await server.close();
    }
  }, 30_000);

  it('supports an application-defined transform without a coordinator', async () => {
    const { root, configPath } = await fixture(`
      export default { async fetch(request, env) {
        await env.ARTIFACTS.put('text', 'custom extension');
        return Response.json([await env.ARTIFACTS.text('text'), await env.ARTIFACTS.text('missing')]);
      } };
    `);

    await writeFile(
      join(root, 'text.ts'),
      `
      import { extendBinding } from '@durability/transforms';
      export function withText(bucket) {
        return extendBinding(bucket, { async text(key) {
          const object = await bucket.get(key);
          return object ? object.text() : null;
        } });
      }
    `
    );

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [
        doTransforms({
          wrangler: configPath,
          bindings: {
            ARTIFACTS: {
              bindingType: 'r2_bucket',
              module: './text.ts',
              factory: 'withText',
            },
          },
          cloudflare: {
            remoteBindings: false,
            persistState: false,
            inspectorPort: false,
          },
        }),
      ],
    });

    try {
      await server.listen();
      const response = await fetch(server.resolvedUrls!.local[0]!);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(['custom extension', null]);
    } finally {
      await server.close();
    }
  }, 30_000);
});
