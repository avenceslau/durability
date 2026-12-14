import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  cleanOutcome,
  lintSingle,
  lintWorkspace,
  oxlintPath,
  pluginPath,
  reportedOutcome,
} from '../../test-helpers.ts';

const expectedDiagnostic =
  'Worker HTTP entrypoint must route inbound fetch requests through a Hono app';

const lintRequireHono = (source: string) => lintSingle(source, 'require-hono');

type FixtureCase = [name: string, source: string];

describe('durability/require-hono', () => {
  const rawDefaultObjectCases: FixtureCase[] = [
    [
      'async fetch method',
      `
        export default {
          async fetch(request: Request) {
            return new Response('ok');
          },
        };
      `,
    ],
    [
      'arrow fetch property with satisfies',
      `
        export default {
          fetch: (request: Request, env: Env) => new Response('ok'),
        } satisfies ExportedHandler<Env>;
      `,
    ],
    [
      'local fetch function reference',
      `
        const handleFetch = async (request: Request) => new Response('ok');
        export default { fetch: handleFetch };
      `,
    ],
    [
      'default-exported worker object variable',
      `
        const worker = {
          fetch(request: Request) {
            return Response.json({ ok: true });
          },
        };
        export default worker;
      `,
    ],
    [
      'named default export of worker object',
      `
        const worker = {
          fetch(request: Request) {
            return new Response('ok');
          },
        };
        export { worker as default };
      `,
    ],
    [
      'factory returning worker object',
      `
        const createWorker = () => ({
          fetch(request: Request) {
            return new Response('ok');
          },
        });
        export default createWorker();
      `,
    ],
  ];

  it.each(rawDefaultObjectCases)(
    'flags raw default object fetch handler: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  );

  const rawWorkerEntrypointCases: FixtureCase[] = [
    [
      'default WorkerEntrypoint class',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export default class ApiWorker extends WorkerEntrypoint {
          override fetch(request: Request) {
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'named aliased WorkerEntrypoint class',
      `
        import { WorkerEntrypoint as BaseWorker } from 'cloudflare:workers';
        export class AdminWorker extends BaseWorker {
          async fetch(request: Request) {
            return new Response('admin');
          }
        }
      `,
    ],
    [
      'subclass with arrow fetch field via namespace import',
      `
        import * as cf from 'cloudflare:workers';
        class BaseEntrypoint extends cf.WorkerEntrypoint {}
        export class ChildEntrypoint extends BaseEntrypoint {
          fetch = (request: Request) => new Response('child');
        }
      `,
    ],
    [
      'anonymous default WorkerEntrypoint class',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export default class extends WorkerEntrypoint {
          fetch(request: Request) {
            return new Response('anon');
          }
        }
      `,
    ],
  ];

  it.each(rawWorkerEntrypointCases)(
    'flags raw WorkerEntrypoint fetch implementation: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  );

  const nonHonoAndInvalidDelegationCases: FixtureCase[] = [
    [
      'unused Hono app with raw fetch handler',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        app.get('/', (c) => c.text('unused'));
        export default {
          fetch(request: Request) {
            return new Response('raw');
          },
        };
      `,
    ],
    [
      'plain object fetch reference',
      `
        const fakeApp = {
          fetch(request: Request) {
            return new Response('fake');
          },
        };
        export default {
          fetch: fakeApp.fetch,
        };
      `,
    ],
    [
      'Hono imported from non-hono package',
      `
        import { Hono } from 'not-hono';
        const app = new Hono();
        export default {
          fetch: app.fetch,
        };
      `,
    ],
    [
      'local Hono class',
      `
        class Hono {
          fetch(request: Request) {
            return new Response('local');
          }
        }
        const app = new Hono();
        export default {
          fetch: app.fetch,
        };
      `,
    ],
    [
      'shadowed app inside fetch handler',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch(request: Request) {
            const app = { fetch: () => new Response('shadowed') };
            return app.fetch(request);
          },
        };
      `,
    ],
    [
      'outbound global fetch call',
      `
        export default {
          fetch(request: Request) {
            return fetch(request);
          },
        };
      `,
    ],
    [
      'discarded app.fetch result followed by raw Response',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          async fetch(request: Request, env: Env, ctx: ExecutionContext) {
            await app.fetch(request, env, ctx);
            return new Response('raw');
          },
        };
      `,
    ],
    [
      'app.fetch called with fabricated Request',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            return app.fetch(new Request('https://example.com/fixed'), env, ctx);
          },
        };
      `,
    ],
    [
      'manual pathname branch before app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            if (new URL(request.url).pathname === '/health') {
              return new Response('ok');
            }
            return app.fetch(request, env, ctx);
          },
        };
      `,
    ],
    [
      'reassigned app variable',
      `
        import { Hono } from 'hono';
        let app: { fetch: (req: Request) => Response | Promise<Response> } = new Hono();
        app = { fetch: () => new Response('replaced') };
        export default {
          fetch: app.fetch,
        };
      `,
    ],
    [
      'WorkerEntrypoint field overwritten with plain object',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        import { Hono } from 'hono';
        export default class ApiWorker extends WorkerEntrypoint<Env> {
          private app: { fetch: (req: Request) => Response | Promise<Response> } = new Hono();
          constructor(ctx: ExecutionContext, env: Env) {
            super(ctx, env);
            this.app = { fetch: () => new Response('raw') };
          }
          override fetch(request: Request) {
            return this.app.fetch(request);
          }
        }
      `,
    ],
  ];

  it.each(nonHonoAndInvalidDelegationCases)(
    'flags non-Hono or non-genuine delegation: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  );

  const directHonoExportCases: FixtureCase[] = [
    [
      'default export of Hono instance',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        app.get('/', (c) => c.text('ok'));
        export default app;
      `,
    ],
    [
      'fluent hono/tiny chain',
      `
        import { Hono } from 'hono/tiny';
        export default new Hono()
          .basePath('/api')
          .get('/health', (c) => c.json({ ok: true }));
      `,
    ],
    [
      'aliased Hono import with satisfies',
      `
        import { Hono as App } from 'hono';
        const app = new App<{ Bindings: Env }>().get('/', (c) => c.text('ok'));
        export default app satisfies ExportedHandler<Env>;
      `,
    ],
    [
      'namespace import with named default export',
      `
        import * as hono from 'hono';
        const app = new hono.Hono();
        export { app as default };
      `,
    ],
    [
      'local Hono subclass',
      `
        import { Hono } from 'hono';
        class ApiApp extends Hono<{ Bindings: Env }> {}
        export default new ApiApp().get('/', (c) => c.text('ok'));
      `,
    ],
    [
      'local Hono factory function',
      `
        import { Hono } from 'hono';
        function createApp() {
          const app = new Hono();
          app.get('/', (c) => c.text('ok'));
          return app;
        }
        export default createApp();
      `,
    ],
  ];

  it.each(directHonoExportCases)(
    'accepts direct Hono app export: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(cleanOutcome);
    }
  );

  const delegationCases: FixtureCase[] = [
    [
      'mixed Worker binding app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        app.get('/', (c) => c.text('ok'));
        export default {
          fetch: app.fetch,
          async scheduled(controller: ScheduledController, env: Env) {},
          async queue(batch: MessageBatch, env: Env) {},
        } satisfies ExportedHandler<Env>;
      `,
    ],
    [
      'mixed Worker using app.fetch.bind(app)',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: app.fetch.bind(app),
          async queue(batch: MessageBatch) {},
        };
      `,
    ],
    [
      'destructured fetch from Hono app',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        const { fetch } = app;
        export default { fetch };
      `,
    ],
    [
      'mixed Worker delegating directly to app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        app.get('/', (c) => c.text('ok'));
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            return app.fetch(request, env, ctx);
          },
          async scheduled(controller: ScheduledController, env: Env) {},
        };
      `,
    ],
    [
      'rest-parameter forwarding to app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: (...args: [Request, Env, ExecutionContext]) => app.fetch(...args),
        };
      `,
    ],
    [
      'derived Request and reconstructed Response around app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        export default {
          async fetch(request: Request, env: Env, ctx: ExecutionContext) {
            const traced = new Request(request, { headers: request.headers });
            const response = await app.fetch(traced, env, ctx);
            return new Response(response.body, response);
          },
        };
      `,
    ],
    [
      'try/catch guarding app.fetch delegation',
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        export default {
          async fetch(request: Request, env: Env, ctx: ExecutionContext) {
            try {
              return await app.fetch(request, env, ctx);
            } catch {
              return new Response('Internal Server Error', { status: 500 });
            }
          },
        };
      `,
    ],
    [
      'local helper delegating to app.fetch',
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        const routeRequest = (request: Request, env: Env, ctx: ExecutionContext) =>
          app.fetch(request, env, ctx);
        export default {
          fetch: routeRequest,
        };
      `,
    ],
    [
      'WorkerEntrypoint delegating to module-level app',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        app.get('/health', (c) => c.text('ok'));
        export default class ApiWorker extends WorkerEntrypoint<Env> {
          override fetch(request: Request) {
            return app.fetch(request, this.env, this.ctx);
          }
          async ping() {
            return 'pong';
          }
        }
      `,
    ],
    [
      'WorkerEntrypoint delegating to readonly app field',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        import { Hono } from 'hono';
        export default class ApiWorker extends WorkerEntrypoint<Env> {
          private readonly app = new Hono<{ Bindings: Env }>().get('/', (c) => c.text('ok'));
          override fetch(request: Request) {
            return this.app.fetch(request, this.env, this.ctx);
          }
        }
      `,
    ],
    [
      'WorkerEntrypoint delegating to constructor-initialized app field',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        import { Hono } from 'hono';
        export default class ApiWorker extends WorkerEntrypoint<Env> {
          private readonly app: Hono<{ Bindings: Env }>;
          constructor(ctx: ExecutionContext, env: Env) {
            super(ctx, env);
            this.app = new Hono<{ Bindings: Env }>();
          }
          override fetch(request: Request) {
            return this.app.fetch(request, this.env, this.ctx);
          }
        }
      `,
    ],
    [
      'per-request Hono app constructed inside fetch',
      `
        import { Hono } from 'hono';
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            const app = new Hono<{ Bindings: Env }>();
            app.get('/', (c) => c.text('ok'));
            return app.fetch(request, env, ctx);
          },
        };
      `,
    ],
  ];

  it.each(delegationCases)(
    'accepts bound app.fetch or genuine delegation: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(cleanOutcome);
    }
  );

  const excludedCases: FixtureCase[] = [
    [
      'named DurableObject fetch method',
      `
        import { DurableObject } from 'cloudflare:workers';
        export class Room extends DurableObject {
          override fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
    ],
    [
      'default-exported DurableObject fetch method',
      `
        import { DurableObject } from 'cloudflare:workers';
        export default class Room extends DurableObject {
          fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
    ],
    [
      'RPC-only WorkerEntrypoint',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export class EmailConsumer extends WorkerEntrypoint {
          async consume(messages: unknown[]) {
            await fetch('https://example.com/send', { method: 'POST' });
          }
        }
      `,
    ],
    [
      'non-HTTP Worker handlers',
      `
        export default {
          async queue(batch: MessageBatch) {
            await fetch('https://example.com/ingest');
          },
          async scheduled(controller: ScheduledController) {},
          async tail(events: TraceItem[]) {},
          async email(message: ForwardableEmailMessage) {},
        };
      `,
    ],
    [
      'WorkflowEntrypoint without HTTP handler',
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
        export class OrderWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('call', async () => fetch('https://example.com'));
          }
        }
      `,
    ],
    [
      'helper fetch functions, objects, and plain classes',
      `
        export function fetch(url: string) {
          return new Response(url);
        }
        export const client = {
          fetch(url: string) {
            return globalThis.fetch(url);
          },
        };
        export class ApiClient {
          fetch(url: string) {
            return globalThis.fetch(url);
          }
        }
        export default class DefaultClient {
          fetch(url: string) {
            return globalThis.fetch(url);
          }
        }
      `,
    ],
  ];

  it.each(excludedCases)(
    'excludes non-HTTP or non-entrypoint: %s',
    (_name, source) => {
      expect(lintRequireHono(source)).toEqual(cleanOutcome);
    }
  );

  it.each(['worker.test.ts', '__tests__/mock-worker.ts', 'tests/worker.ts'])(
    'excludes test file without wrangler config: %s',
    (filename) => {
      const rawFixture = `export default { fetch() { return new Response('fixture'); } };`;

      expect(lintSingle(rawFixture, 'require-hono', filename)).toEqual(
        cleanOutcome
      );
    }
  );

  it('uses wrangler main to scope checks to the entrypoint and follows relative Hono imports', () => {
    const validWorkspace = lintWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'api-worker',
          main: 'src/index.ts',
        }),
        'src/app.ts': `
          import { Hono } from 'hono';
          export const app = new Hono();
          app.get('/health', (c) => c.text('ok'));
          export const createApp = () => {
            const instance = new Hono();
            return instance;
          };
          export default app;
        `,
        'src/helper.ts': `
          export default {
            fetch() {
              return new Response('helper-not-entrypoint');
            },
          };
        `,
        'src/index.ts': `
          import { app, createApp } from './app';
          const fallback = createApp();
          export default {
            fetch(request: Request, env: Env, ctx: ExecutionContext) {
              if (request.headers.has('x-alt')) {
                return fallback.fetch(request, env, ctx);
              }
              return app.fetch(request, env, ctx);
            },
            async scheduled() {},
          };
        `,
      },
      { 'durability/require-hono': 'error' },
      ['src/helper.ts', 'src/index.ts']
    );

    expect(validWorkspace).toEqual(cleanOutcome);
  });

  it('flags non-Hono relative imports used at the wrangler main entrypoint', () => {
    const invalidImportedNonHono = lintWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'api-worker',
          main: 'src/index.ts',
        }),
        'src/fake.ts': `
          export const fakeApp = {
            fetch() {
              return new Response('not-hono');
            },
          };
        `,
        'src/index.ts': `
          import { fakeApp } from './fake';
          export default {
            fetch: fakeApp.fetch,
          };
        `,
      },
      { 'durability/require-hono': 'error' },
      ['src/index.ts']
    );

    expect(invalidImportedNonHono).toEqual(reportedOutcome(expectedDiagnostic));
  });

  it('passes cleanly on all repository examples', () => {
    const examplesDirectory = resolve(process.cwd(), '../..', 'examples');

    if (!existsSync(examplesDirectory)) {
      return;
    }

    const tempDirectory = mkdtempSync(join(tmpdir(), 'durability-examples-'));
    const configPath = join(tempDirectory, '.oxlintrc.json');

    writeFileSync(
      configPath,
      JSON.stringify({
        jsPlugins: [{ name: 'durability', specifier: pluginPath }],
        rules: {
          'no-unused-vars': 'off',
          'durability/require-hono': 'error',
        },
      })
    );

    try {
      const spawnOutput = spawnSync(
        oxlintPath,
        ['--config', configPath, '--format', 'unix', examplesDirectory],
        { cwd: resolve(process.cwd(), '../..'), encoding: 'utf8' }
      );

      expect({
        status: spawnOutput.status,
        output: `${spawnOutput.stdout}${spawnOutput.stderr}`,
      }).toEqual(cleanOutcome);
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  });
});
