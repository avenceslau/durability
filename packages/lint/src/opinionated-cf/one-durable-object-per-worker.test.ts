import { describe, expect, it } from 'vitest';

import { lintSingle, lintWorkspace } from '../test-helpers.ts';

const ruleName = 'one-durable-object-per-worker';

const lintDoWorkspace = (files: Record<string, string>, targets: string[]) =>
  lintWorkspace(files, { [`durability/${ruleName}`]: 'error' }, targets);

describe('one-durable-object-per-worker', () => {
  it.each([
    `
      import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers';

      export class Counter extends DurableObject {}
      export class Helper {}
      export class Api extends WorkerEntrypoint {}
      export class BillingWorkflow extends WorkflowEntrypoint {}
      export const VERSION = 1;
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      export class Helper {}
      export function format() { return 'ok'; }
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject } from 'cloudflare:workers';

      export abstract class BaseObject extends DurableObject {}
      export class Counter extends BaseObject {}
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject } from 'cloudflare:workers';

      class InternalObject extends DurableObject {}
      export class Counter extends DurableObject {}
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject } from 'cloudflare:workers';

      export class First extends DurableObject {}
      export type { First as FirstType };
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject } from 'cloudflare:workers';

      export class SharedFirst extends DurableObject {}
      export class SharedSecond extends DurableObject {}
    `,
    `
      import { DurableObject } from 'other-package';

      export class First extends DurableObject {}
      export class Second extends DurableObject {}
      export default { fetch() { return new Response('ok'); } };
    `,
  ])('accepts valid Worker and helper module exports', (source) => {
    const lintOutcome = lintSingle(source, ruleName);

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it('ignores helper modules in a Wrangler project while allowing one re-exported DO', () => {
    const lintOutcome = lintDoWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'billing-api',
          main: 'src/index.ts',
        }),
        'src/objects.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class BillingObject extends DurableObject {}
          export class InvoiceObject extends DurableObject {}
        `,
        'src/index.ts': `
          export { BillingObject } from './objects';
          export default { fetch() { return new Response('ok'); } };
        `,
      },
      ['src/objects.ts', 'src/index.ts']
    );

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it.each([
    `
      import { DurableObject } from 'cloudflare:workers';

      export class First extends DurableObject {}
      export class Second extends DurableObject {}
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject as BaseDO } from 'cloudflare:workers';

      export class First extends BaseDO {}
      export class Second extends BaseDO {}
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import * as cf from 'cloudflare:workers';

      class LocalBase extends cf.DurableObject {}
      export class First extends LocalBase {}
      export const Second = class extends cf.DurableObject {};
      export default { fetch() { return new Response('ok'); } };
    `,
    `
      import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

      class First extends DurableObject {}
      class Second extends DurableObject {}
      export class Rpc extends WorkerEntrypoint {}
      export { First, Second as SecondAlias };
    `,
  ])(
    'rejects multiple Durable Object exports from the same Worker',
    (source) => {
      const lintOutcome = lintSingle(source, ruleName);

      expect(lintOutcome.status).toBe(1);
      expect(lintOutcome.output).toContain(
        'This Worker exports multiple Durable Object classes'
      );
    }
  );

  it('rejects multiple re-exported Durable Objects from a Wrangler entrypoint', () => {
    const lintOutcome = lintDoWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'billing-api',
          main: 'src/index.ts',
        }),
        'src/billing.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class BillingObject extends DurableObject {}
        `,
        'src/invoice.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class InvoiceObject extends DurableObject {}
        `,
        'src/index.ts': `
          export { BillingObject } from './billing';
          export { InvoiceObject } from './invoice';
        `,
      },
      ['src/index.ts']
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain('BillingObject and InvoiceObject');
  });

  it('rejects multiple local Durable Objects declared in wrangler.toml', () => {
    const lintOutcome = lintDoWorkspace(
      {
        'wrangler.toml': `
          name = "billing"
          main = "src/index.ts"

          [[durable_objects.bindings]]
          name = "FIRST"
          class_name = "LegacyFirst"

          [[durable_objects.bindings]]
          name = "SECOND"
          class_name = "LegacySecond"
        `,
        'src/index.ts': `
          export class LegacyFirst {}
          export class LegacySecond {}
        `,
      },
      ['src/index.ts']
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain('LegacyFirst and LegacySecond');
  });

  it('ignores remote Durable Object bindings with script_name in wrangler.jsonc', () => {
    const lintOutcome = lintDoWorkspace(
      {
        'wrangler.jsonc': `{
          // Worker with one local DO and one remote DO binding
          "name": "billing-api",
          "main": "src/index.ts",
          "durable_objects": {
            "bindings": [
              { "name": "BILLING", "class_name": "BillingObject" },
              { "name": "USERS", "class_name": "UsersObject", "script_name": "users-worker" },
            ],
          },
        }`,
        'src/index.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class BillingObject extends DurableObject {}
          export class UsersObject {}
          export default { fetch() { return new Response('ok'); } };
        `,
      },
      ['src/index.ts']
    );

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it('rejects multiple Durable Objects re-exported through export * or local imports', () => {
    const starExportOutcome = lintDoWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'billing-api',
          main: 'src/index.ts',
        }),
        'src/dos.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class FirstDO extends DurableObject {}
          export class SecondDO extends DurableObject {}
        `,
        'src/index.ts': `export * from './dos';\n`,
      },
      ['src/index.ts']
    );

    expect(starExportOutcome.status).toBe(1);
    expect(starExportOutcome.output).toContain('FirstDO and SecondDO');

    const localImportOutcome = lintDoWorkspace(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'billing-api',
          main: 'src/index.ts',
        }),
        'src/first.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class FirstDO extends DurableObject {}
        `,
        'src/second.ts': `
          import { DurableObject } from 'cloudflare:workers';
          export class SecondDO extends DurableObject {}
        `,
        'src/index.ts': `
          import { FirstDO } from './first';
          import { SecondDO } from './second';
          export { FirstDO, SecondDO };
        `,
      },
      ['src/index.ts']
    );

    expect(localImportOutcome.status).toBe(1);
    expect(localImportOutcome.output).toContain('FirstDO and SecondDO');
  });
});
