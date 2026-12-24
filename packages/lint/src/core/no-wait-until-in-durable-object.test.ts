import { describe, expect, it } from 'vitest';

import { lintSingle as lint } from '../test-helpers.ts';

describe('no-wait-until-in-durable-object', () => {
  const reports = (output: string) =>
    output.match(/waitUntil\(\) does not make work durable/g) ?? [];

  it.each([
    [
      'a DurableObject subclass',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a renamed DurableObject import',
      `
        import { DurableObject as Base } from 'cloudflare:workers';

        class Jobs extends Base<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a namespace import',
      `
        import * as workers from 'cloudflare:workers';

        class Jobs extends workers.DurableObject<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a private state field',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          #state: DurableObjectState;

          constructor(state: DurableObjectState, env: Env) {
            super(state, env);
            this.#state = state;
          }

          fetch() {
            this.#state.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'the state passed to the constructor',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          constructor(ctx: DurableObjectState, env: Env) {
            super(ctx, env);
            ctx.waitUntil(env.QUEUE.send('loaded'));
          }
        }
      `,
    ],
    [
      'a callback in a method',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            setTimeout(() => this.ctx.waitUntil(this.env.QUEUE.send('job')), 10);
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a class holding a durability helper',
      `
        class Jobs {
          durability = createDurability();

          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
  ])('rejects waitUntil() in %s', (_name, source) => {
    const result = lint(source, 'no-wait-until-in-durable-object');

    expect(result.status).toBe(1);
    expect(reports(result.output)).toHaveLength(1);
  });

  it('reports waitUntil() in a method once, where it is written', () => {
    const result = lint(
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.notify();
            return new Response('ok');
          }

          notify() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
          }
        }
      `,
      'no-wait-until-in-durable-object'
    );

    expect(result.status).toBe(1);
    expect(reports(result.output)).toHaveLength(1);
    expect(result.output).not.toContain('notify() calls waitUntil()');
  });

  it('rejects waitUntil() through a function declared outside the class', () => {
    const result = lint(
      `
        import { DurableObject } from 'cloudflare:workers';

        const sendLater = (ctx: DurableObjectState, queue: Queue) =>
          ctx.waitUntil(queue.send('job'));

        class Jobs extends DurableObject<Env> {
          fetch() {
            sendLater(this.ctx, this.env.QUEUE);
            return new Response('ok');
          }
        }
      `,
      'no-wait-until-in-durable-object'
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'sendLater() calls waitUntil() on the Durable Object state, which does not make work durable'
    );
  });

  it.each([
    [
      'a WorkerEntrypoint',
      `
        import { WorkerEntrypoint } from 'cloudflare:workers';

        class Api extends WorkerEntrypoint<Env> {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a module Worker handler',
      `
        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            ctx.waitUntil(env.QUEUE.send('job'));
            return new Response('ok');
          },
          scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
            ctx.waitUntil(env.QUEUE.send('tick'));
          },
        };
      `,
    ],
    [
      'a helper called from a module Worker handler',
      `
        const sendLater = (ctx: ExecutionContext, queue: Queue) =>
          ctx.waitUntil(queue.send('job'));

        export default {
          fetch(request: Request, env: Env, ctx: ExecutionContext) {
            sendLater(ctx, env.QUEUE);
            return new Response('ok');
          },
        };
      `,
    ],
    [
      'another object in a Durable Object',
      `
        import { DurableObject } from 'cloudflare:workers';

        class Jobs extends DurableObject<Env> {
          fetch() {
            this.tracker.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
    [
      'a class extending a DurableObject not from cloudflare:workers',
      `
        class DurableObject {}

        class Jobs extends DurableObject {
          fetch() {
            this.ctx.waitUntil(this.env.QUEUE.send('job'));
            return new Response('ok');
          }
        }
      `,
    ],
  ])('accepts waitUntil() in %s', (_name, source) => {
    const result = lint(source, 'no-wait-until-in-durable-object');

    expect(result).toEqual({ status: 0, output: '' });
  });
});
