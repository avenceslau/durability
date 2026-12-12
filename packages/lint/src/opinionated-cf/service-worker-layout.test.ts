import { describe, expect, it } from 'vitest';

import {
  lintWorkspace,
  workerFiles,
  workerSource,
  type RuleConfigEntry,
} from '../test-helpers.ts';

const lintLayout = (
  files: Record<string, string>,
  targets: string[],
  ruleConfig: RuleConfigEntry = 'error'
) =>
  lintWorkspace(
    files,
    { 'durability/service-worker-layout': ruleConfig },
    targets
  );

describe('service-worker-layout', () => {
  it('accepts a multi-service monorepo with apps/<service>/<worker>', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing/api', 'billing-api'),
        ...workerFiles('apps/billing/events', 'billing-events'),
        ...workerFiles('apps/orders/api', 'orders-api'),
        ...workerFiles('apps/orders/events', 'orders-events'),
        'packages/shared/src/utils.ts': 'export const value = 1;\n',
      },
      [
        'apps/billing/api/src/index.ts',
        'apps/billing/events/src/index.ts',
        'apps/orders/api/src/index.ts',
        'apps/orders/events/src/index.ts',
        'packages/shared/src/utils.ts',
      ]
    );

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it('accepts custom root folder names and services directly at repo root', () => {
    const customRootOutcome = lintLayout(
      {
        ...workerFiles('domains/billing/api', 'billing-api'),
        ...workerFiles('domains/billing/events', 'billing-events'),
        ...workerFiles('domains/orders/api', 'orders-api'),
        ...workerFiles('domains/orders/events', 'orders-events'),
      },
      ['domains/billing/api/src/index.ts', 'domains/orders/api/src/index.ts']
    );

    expect(customRootOutcome).toEqual({ status: 0, output: '' });

    const rootLevelOutcome = lintLayout(
      {
        ...workerFiles('billing/api', 'billing-api'),
        ...workerFiles('billing/events', 'billing-events'),
        ...workerFiles('orders/api', 'orders-api'),
        ...workerFiles('orders/events', 'orders-events'),
      },
      ['billing/api/src/index.ts', 'orders/events/src/index.ts']
    );

    expect(rootLevelOutcome).toEqual({ status: 0, output: '' });
  });

  it('accepts single-service repos with multiple Workers in sibling directories', () => {
    const flatSingleOutcome = lintLayout(
      {
        ...workerFiles('api', 'billing-api'),
        ...workerFiles('events', 'billing-events'),
      },
      ['api/src/index.ts', 'events/src/index.ts']
    );

    expect(flatSingleOutcome).toEqual({ status: 0, output: '' });

    const groupedSingleOutcome = lintLayout(
      {
        ...workerFiles('workers/api', 'billing-api'),
        ...workerFiles('workers/events', 'billing-events'),
      },
      ['workers/api/src/index.ts', 'workers/events/src/index.ts']
    );

    expect(groupedSingleOutcome).toEqual({ status: 0, output: '' });

    const singleServiceInServicesDir = lintLayout(
      {
        ...workerFiles('services/billing/api', 'billing-api'),
        ...workerFiles('services/billing/events', 'billing-events'),
      },
      ['services/billing/api/src/index.ts'],
      ['error', { roots: ['services'], mode: 'multi-service' }]
    );

    expect(singleServiceInServicesDir).toEqual({ status: 0, output: '' });
  });

  it('supports explicit roots to ignore unrelated Workers outside service roots', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('services/billing/api', 'billing-api'),
        ...workerFiles('services/billing/events', 'billing-events'),
        ...workerFiles('docs', 'docs-site'),
      },
      ['services/billing/api/src/index.ts', 'docs/src/index.ts'],
      ['error', { roots: ['services'] }]
    );

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });

  it('rejects a single Worker placed at the repository root', () => {
    const lintOutcome = lintLayout(
      {
        'wrangler.jsonc': JSON.stringify({
          name: 'monolith',
          main: 'src/index.ts',
        }),
        'src/index.ts': workerSource,
      },
      ['src/index.ts']
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain('is placed at the repository root');
  });

  it('rejects a single-Worker service even when non-Worker folders or deep source files exist', () => {
    const nonWorkerSiblingOutcome = lintLayout(
      {
        ...workerFiles('services/billing/api', 'billing-api'),
        'services/billing/shared/utils.ts': 'export const shared = true;\n',
      },
      ['services/billing/api/src/index.ts', 'services/billing/shared/utils.ts']
    );

    expect(nonWorkerSiblingOutcome.status).toBe(1);
    expect(nonWorkerSiblingOutcome.output).toContain(
      'contains only one Worker'
    );

    const deepSourceOutcome = lintLayout(
      {
        'services/billing/wrangler.toml': `name = "billing"\nmain = "src/a/b/c/index.ts"\n`,
        'services/billing/src/a/b/c/index.ts': workerSource,
      },
      ['services/billing/src/a/b/c/index.ts']
    );

    expect(deepSourceOutcome.status).toBe(1);
    expect(deepSourceOutcome.output).toContain('contains only one Worker');
  });

  it('rejects a service with only one Worker in a multi-service monorepo', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing/api', 'billing-api'),
        ...workerFiles('apps/billing/events', 'billing-events'),
        ...workerFiles('apps/orders/api', 'orders-api'),
      },
      [
        'apps/billing/api/src/index.ts',
        'apps/billing/events/src/index.ts',
        'apps/orders/api/src/index.ts',
      ]
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Service "apps/orders" contains only one Worker'
    );
    expect(lintOutcome.output).not.toContain('apps/billing');
  });

  it('rejects a flat Worker missing a service directory alongside multi-Worker services', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing/api', 'billing-api'),
        ...workerFiles('apps/billing/events', 'billing-events'),
        ...workerFiles('apps/orders', 'orders'),
      },
      ['apps/billing/api/src/index.ts', 'apps/orders/src/index.ts']
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Worker "apps/orders" is not grouped inside a service directory'
    );
  });

  it('rejects flat Workers under a multi-service root when mode is multi-service', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing', 'billing'),
        ...workerFiles('apps/orders', 'orders'),
      },
      ['apps/billing/src/index.ts', 'apps/orders/src/index.ts'],
      ['error', { roots: ['apps'], mode: 'multi-service' }]
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'is not grouped inside a service directory'
    );
  });

  it('rejects nested Worker directories', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing', 'billing-root'),
        ...workerFiles('apps/billing/events', 'billing-events'),
      },
      ['apps/billing/src/index.ts', 'apps/billing/events/src/index.ts']
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'is nested with another Worker directory'
    );
  });

  it('rejects multiple service directories when mode is single-service', () => {
    const lintOutcome = lintLayout(
      {
        ...workerFiles('apps/billing/api', 'billing-api'),
        ...workerFiles('apps/billing/events', 'billing-events'),
        ...workerFiles('apps/orders/api', 'orders-api'),
        ...workerFiles('apps/orders/events', 'orders-events'),
      },
      ['apps/billing/api/src/index.ts'],
      ['error', { mode: 'single-service' }]
    );

    expect(lintOutcome.status).toBe(1);
    expect(lintOutcome.output).toContain(
      'Workers in single-service mode must share one service directory'
    );
  });

  it('handles wrangler.json without main and ignores Pages-only configs', () => {
    const lintOutcome = lintLayout(
      {
        'services/billing/api/wrangler.json': JSON.stringify({
          name: 'billing-api',
        }),
        'services/billing/api/src/index.ts': workerSource,
        'services/billing/events/wrangler.json': JSON.stringify({
          name: 'billing-events',
        }),
        'services/billing/events/src/index.ts': workerSource,
        'marketing/wrangler.jsonc': JSON.stringify({
          name: 'marketing-pages',
          pages_build_output_dir: 'dist',
        }),
        'marketing/src/index.ts': workerSource,
      },
      [
        'services/billing/api/src/index.ts',
        'services/billing/events/src/index.ts',
        'marketing/src/index.ts',
      ]
    );

    expect(lintOutcome).toEqual({ status: 0, output: '' });
  });
});
