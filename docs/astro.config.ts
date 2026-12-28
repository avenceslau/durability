import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';
import nimbus, {
  defineConfig as defineNimbusConfig,
} from '@cloudflare/nimbus-docs';
import { tableScroll } from '@cloudflare/nimbus-docs/markdown';
import react from '@astrojs/react';
import { docsOrigin } from './src/site';

const playground = process.env.TENET_PLAYGROUND === '1';

const stablePrimitives = [
  'operations',
  'alarms',
  'scheduler',
  'fanout',
  'log',
  'routing',
  'socket',
  'client',
];

const experimentalPrimitives = [
  'outbox',
  'schedule',
  'machine',
  'tracker',
  'topology',
  'semaphore',
  'semaphore-queue',
];

const nimbusConfig = defineNimbusConfig({
  site: docsOrigin,
  title: 'Durability',
  description: 'Composable durable capabilities for Cloudflare Workers.',
  locale: 'en',
  github: 'https://github.com/avenceslau/durability',
  editPattern: 'https://github.com/avenceslau/durability/edit/main/docs/{path}',
  sidebar: {
    items: [
      {
        label: 'Start here',
        items: ['index', 'getting-started', 'concepts', 'capabilities'],
      },
      {
        label: 'Build & operate',
        items: ['production', 'examples'],
      },
      {
        label: 'Primitives',
        items: [
          ...stablePrimitives.map((name) => `primitives/${name}`),
          'primitives/r2-multipart',
        ],
      },
      {
        label: 'Experimental primitives',
        collapsed: true,
        items: experimentalPrimitives.map((name) => `primitives/${name}`),
      },
      {
        label: 'Composition guides',
        items: [
          'compositions',
          'compositions/recurring-billing',
          'compositions/email-delivery',
          'compositions/job-dashboard',
          'compositions/account-concurrency',
          'compositions/event-stream',
        ],
      },
      {
        label: 'Integrations',
        items: [
          'integrations',
          'integrations/tanstack-db',
          'integrations/vite',
        ],
      },
      {
        label: 'RPC transforms',
        items: [
          { label: 'Caller and callee transforms', link: '/transforms/' },
          { label: 'API reference', link: '/reference/transforms/' },
        ],
      },
      {
        label: 'Storage & migrations',
        items: [
          { label: 'Reversible migrations', link: '/storage/' },
          { label: 'Migrations reference', link: '/reference/migrations/' },
          { label: 'Storage types reference', link: '/reference/storage/' },
        ],
      },
      {
        label: 'Static analysis',
        items: [
          {
            label: 'Oxlint',
            items: [
              { label: 'Set up Oxlint', link: '/lint/' },
              { label: 'Rule reference', link: '/reference/lint/' },
            ],
          },
          {
            label: 'Tenet',
            items: [
              { label: 'Set up Tenet', link: '/tenet/' },
              ...(playground
                ? [
                    {
                      label: 'Playground (experimental)',
                      link: '/tenet/playground/',
                    },
                  ]
                : []),
              'tenet/safe-rollouts',
              'tenet/migrations',
              'tenet/comparisons',
              'tenet/workspaces',
              'tenet/caller-detection',
              'tenet/type-checking',
              'tenet/editors',
            ],
          },
        ],
      },
      {
        label: 'Internals',
        collapsed: true,
        items: [
          'internals',
          ...[...stablePrimitives, ...experimentalPrimitives].map(
            (name) => `internals/${name}`
          ),
        ],
      },
      {
        label: 'Reference',
        collapsed: true,
        items: [
          'reference',
          'reference/guarantees',
          'reference/retries',
          'reference/identity',
          'reference/memoization',
          'reference/retention',
          'reference/lifecycle',
          'reference/tracing',
          'reference/load-envelope',
          'reference/experimental-options',
          'reference/workflow-events',
          'reference/migrating-v3',
          'reference/tanstack-db',
        ],
      },
    ],
  },
});

export default defineConfig({
  output: 'static',
  vite: {
    plugins: [tailwindcss()],
  },
  prefetch: {
    prefetchAll: true,
    defaultStrategy: 'hover',
  },
  integrations: [
    playground && {
      name: 'tenet-playground',
      hooks: {
        'astro:config:setup'({ injectRoute }) {
          injectRoute({
            pattern: '/tenet/playground',
            entrypoint: './src/tenet/Playground.astro',
          });
        },
      },
    },
    // The walkthrough renders the diagram from a plain client script, outside
    // an island, where fast refresh has no preamble to attach to.
    react({ exclude: ['**/src/kit/architecture/**'] }),
    nimbus(nimbusConfig, {
      rules: {
        'nimbus/frontmatter-shape': 'error',
        'nimbus/internal-link': 'error',
      },
      markdown: {
        hastPlugins: [tableScroll()],
        componentMap: {
          ArchitectureWalkthrough: {
            revision: 'architecture-walkthrough-v2',
            render: ({ children }) => children,
          },
        },
        features: { headingAttributes: true },
      },
    }),
  ],
});
