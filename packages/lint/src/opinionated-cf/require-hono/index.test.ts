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

describe('durability/require-hono', () => {
  it('flags raw default object fetch handlers', () => {
    const sources = [
      `
        export default {
          async fetch(request: Request) {
            return new Response('ok');
          },
        };
      `,
      `
        export default {
          fetch: (request: Request, env: Env) => new Response('ok'),
        } satisfies ExportedHandler<Env>;
      `,
      `
        const handleFetch = async (request: Request) => new Response('ok');
        export default { fetch: handleFetch };
      `,
      `
        const worker = {
          fetch(request: Request) {
            return Response.json({ ok: true });
          },
        };
        export default worker;
      `,
      `
        const worker = {
          fetch(request: Request) {
            return new Response('ok');
          },
        };
        export { worker as default };
      `,
      `
        const createWorker = () => ({
          fetch(request: Request) {
            return new Response('ok');
          },
        });
        export default createWorker();
      `,
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => reportedOutcome(expectedDiagnostic))
    );
  });

  it('flags raw WorkerEntrypoint fetch implementations (default and named)', () => {
    const sources = [
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export default class ApiWorker extends WorkerEntrypoint {
          override fetch(request: Request) {
            return new Response('ok');
          }
        }
      `,
      `
        import { WorkerEntrypoint as BaseWorker } from 'cloudflare:workers';
        export class AdminWorker extends BaseWorker {
          async fetch(request: Request) {
            return new Response('admin');
          }
        }
      `,
      `
        import * as cf from 'cloudflare:workers';
        class BaseEntrypoint extends cf.WorkerEntrypoint {}
        export class ChildEntrypoint extends BaseEntrypoint {
          fetch = (request: Request) => new Response('child');
        }
      `,
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export default class extends WorkerEntrypoint {
          fetch(request: Request) {
            return new Response('anon');
          }
        }
      `,
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => reportedOutcome(expectedDiagnostic))
    );
  });

  it('flags stray Hono imports, non-Hono fetch objects, and non-genuine delegation', () => {
    const sources = [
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
      `
        import { Hono } from 'not-hono';
        const app = new Hono();
        export default {
          fetch: app.fetch,
        };
      `,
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
      `
        export default {
          fetch(request: Request) {
            return fetch(request);
          },
        };
      `,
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
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            return app.fetch(new Request('https://example.com/fixed'), env, ctx);
          },
        };
      `,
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
      `
        import { Hono } from 'hono';
        let app: { fetch: (req: Request) => Response | Promise<Response> } = new Hono();
        app = { fetch: () => new Response('replaced') };
        export default {
          fetch: app.fetch,
        };
      `,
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
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => reportedOutcome(expectedDiagnostic))
    );
  });

  it('accepts direct Hono app exports and fluent chains', () => {
    const sources = [
      `
        import { Hono } from 'hono';
        const app = new Hono();
        app.get('/', (c) => c.text('ok'));
        export default app;
      `,
      `
        import { Hono } from 'hono/tiny';
        export default new Hono()
          .basePath('/api')
          .get('/health', (c) => c.json({ ok: true }));
      `,
      `
        import { Hono as App } from 'hono';
        const app = new App<{ Bindings: Env }>().get('/', (c) => c.text('ok'));
        export default app satisfies ExportedHandler<Env>;
      `,
      `
        import * as hono from 'hono';
        const app = new hono.Hono();
        export { app as default };
      `,
      `
        import { Hono } from 'hono';
        class ApiApp extends Hono<{ Bindings: Env }> {}
        export default new ApiApp().get('/', (c) => c.text('ok'));
      `,
      `
        import { Hono } from 'hono';
        function createApp() {
          const app = new Hono();
          app.get('/', (c) => c.text('ok'));
          return app;
        }
        export default createApp();
      `,
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => cleanOutcome)
    );
  });

  it('accepts bound app.fetch and genuine delegation in mixed Workers and WorkerEntrypoints', () => {
    const sources = [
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
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: app.fetch.bind(app),
          async queue(batch: MessageBatch) {},
        };
      `,
      `
        import { Hono } from 'hono';
        const app = new Hono();
        const { fetch } = app;
        export default { fetch };
      `,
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
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: (...args: [Request, Env, ExecutionContext]) => app.fetch(...args),
        };
      `,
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
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        const routeRequest = (request: Request, env: Env, ctx: ExecutionContext) =>
          app.fetch(request, env, ctx);
        export default {
          fetch: routeRequest,
        };
      `,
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
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => cleanOutcome)
    );
  });

  it('excludes Durable Objects, outbound fetch, RPC-only Workers, non-HTTP handlers, and helper exports', () => {
    const sources = [
      `
        import { DurableObject } from 'cloudflare:workers';
        export class Room extends DurableObject {
          override fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
      `
        import { DurableObject } from 'cloudflare:workers';
        export default class Room extends DurableObject {
          fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export class EmailConsumer extends WorkerEntrypoint {
          async consume(messages: unknown[]) {
            await fetch('https://example.com/send', { method: 'POST' });
          }
        }
      `,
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
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
        export class OrderWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('call', async () => fetch('https://example.com'));
          }
        }
      `,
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
    ];

    expect(sources.map(lintRequireHono)).toEqual(
      sources.map(() => cleanOutcome)
    );
  });

  it('excludes test files without wrangler config', () => {
    const rawFixture = `export default { fetch() { return new Response('fixture'); } };`;

    for (const filename of [
      'worker.test.ts',
      '__tests__/mock-worker.ts',
      'tests/worker.ts',
    ]) {
      expect(lintSingle(rawFixture, 'require-hono', filename)).toEqual(
        cleanOutcome
      );
    }
  });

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
