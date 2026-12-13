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
} from '../test-helpers.ts';

const expectedDiagnostic =
  'Worker HTTP entrypoint must route inbound fetch requests through a Hono app';

describe('durability/require-hono', () => {
  it('flags raw default object fetch handlers', () => {
    const cases = [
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

    for (const source of cases) {
      expect(lintSingle(source, 'require-hono')).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  });

  it('flags raw WorkerEntrypoint fetch implementations (default and named)', () => {
    const cases = [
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

    for (const source of cases) {
      expect(lintSingle(source, 'require-hono')).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  });

  it('flags stray Hono imports, non-Hono fetch objects, and non-genuine delegation', () => {
    const cases = [
      // Stray Hono import never used for fetch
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
      // Plain object with a function named fetch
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
      // Hono imported from wrong package
      `
        import { Hono } from 'not-hono';
        const app = new Hono();
        export default {
          fetch: app.fetch,
        };
      `,
      // Locally shadowed Hono class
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
      // Shadowed app inside fetch handler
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
      // Outbound fetch call inside raw handler
      `
        export default {
          fetch(request: Request) {
            return fetch(request);
          },
        };
      `,
      // Ignores app.fetch result and returns raw Response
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
      // Calls app.fetch with fabricated request instead of inbound request
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            return app.fetch(new Request('https://example.com/fixed'), env, ctx);
          },
        };
      `,
      // Manual routing bypasses Hono before delegating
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
      // Reassigned let app cannot be guaranteed to be Hono
      `
        import { Hono } from 'hono';
        let app: { fetch: (req: Request) => Response | Promise<Response> } = new Hono();
        app = { fetch: () => new Response('replaced') };
        export default {
          fetch: app.fetch,
        };
      `,
      // WorkerEntrypoint field overwritten with non-Hono object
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

    for (const source of cases) {
      expect(lintSingle(source, 'require-hono')).toEqual(
        reportedOutcome(expectedDiagnostic)
      );
    }
  });

  it('accepts direct Hono app exports and fluent chains', () => {
    const cases = [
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

    for (const source of cases) {
      expect(lintSingle(source, 'require-hono')).toEqual(cleanOutcome);
    }
  });

  it('accepts bound app.fetch and genuine delegation in mixed Workers and WorkerEntrypoints', () => {
    const cases = [
      // Mixed Worker with app.fetch binding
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
      // Bound with .bind(app)
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: app.fetch.bind(app),
          async queue(batch: MessageBatch) {},
        };
      `,
      // Destructured fetch from Hono app
      `
        import { Hono } from 'hono';
        const app = new Hono();
        const { fetch } = app;
        export default { fetch };
      `,
      // Direct delegation wrapper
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
      // Delegation with rest args
      `
        import { Hono } from 'hono';
        const app = new Hono();
        export default {
          fetch: (...args: [Request, Env, ExecutionContext]) => app.fetch(...args),
        };
      `,
      // Delegation deriving a new Request and inspecting response before returning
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
      // Delegation wrapped in try/catch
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
      // Delegation through local helper function
      `
        import { Hono } from 'hono';
        const app = new Hono<{ Bindings: Env }>();
        const routeRequest = (request: Request, env: Env, ctx: ExecutionContext) =>
          app.fetch(request, env, ctx);
        export default {
          fetch: routeRequest,
        };
      `,
      // WorkerEntrypoint delegating to module-level Hono app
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
      // WorkerEntrypoint holding Hono app on a class field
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
      // WorkerEntrypoint initializing Hono app in constructor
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
      // Per-request Hono app constructed inside fetch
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

    for (const source of cases) {
      expect(lintSingle(source, 'require-hono')).toEqual(cleanOutcome);
    }
  });

  it('excludes Durable Objects, outbound fetch, RPC-only Workers, non-HTTP handlers, and non-entrypoint helpers/tests', () => {
    const cleanSingleCases = [
      // Durable Object fetch method
      `
        import { DurableObject } from 'cloudflare:workers';
        export class Room extends DurableObject {
          override fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
      // Default-exported Durable Object
      `
        import { DurableObject } from 'cloudflare:workers';
        export default class Room extends DurableObject {
          fetch(request: Request) {
            return new Response('room');
          }
        }
      `,
      // RPC-only WorkerEntrypoint (no fetch)
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';
        export class EmailConsumer extends WorkerEntrypoint {
          async consume(messages: unknown[]) {
            await fetch('https://example.com/send', { method: 'POST' });
          }
        }
      `,
      // Queue, scheduled, tail, and email handlers without HTTP fetch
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
      // Workflow-only file
      `
        import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
        export class OrderWorkflow extends WorkflowEntrypoint {
          async run(event: WorkflowEvent<unknown>, step: WorkflowStep) {
            await step.do('call', async () => fetch('https://example.com'));
          }
        }
      `,
      // Named helper functions/objects/plain classes with fetch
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

    for (const source of cleanSingleCases) {
      expect(lintSingle(source, 'require-hono')).toEqual(cleanOutcome);
    }

    // Test files without wrangler config are excluded
    expect(
      lintSingle(
        `export default { fetch() { return new Response('fixture'); } };`,
        'require-hono',
        'worker.test.ts'
      )
    ).toEqual(cleanOutcome);

    expect(
      lintSingle(
        `export default { fetch() { return new Response('fixture'); } };`,
        'require-hono',
        '__tests__/mock-worker.ts'
      )
    ).toEqual(cleanOutcome);

    expect(
      lintSingle(
        `export default { fetch() { return new Response('fixture'); } };`,
        'require-hono',
        'tests/worker.ts'
      )
    ).toEqual(cleanOutcome);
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
