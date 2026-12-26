import {
  getOgImagePages,
  getPageSection,
} from '@cloudflare/nimbus-docs/runtime';
import type { HeadElement } from '@cloudflare/nimbus-docs/types';
import { blueprints } from '../../blueprints/catalog';

export type Card = {
  title: string;
  section?: string;
  description?: string;
  illustration: string;
};

export const playgroundCard: Card = {
  title: 'Tenet playground',
  section: 'Experimental',
  description:
    'Compare Worker RPC signatures in a public GitHub repository or pull request.',
  illustration: 'coupling',
};

export const homeCard: Card = {
  title: 'Durable work. Your objects.',
  description:
    'Retries, alarms and realtime sync for Cloudflare Durable Objects.',
  illustration: 'alarms',
};

type Page = Awaited<ReturnType<typeof getOgImagePages>>[string];

type Blueprint = (typeof blueprints)[number];

const relatedArt = new Map([
  ['getting-started', 'operations'],
  ['job-dashboard', 'operations'],
  ['memoization', 'operations'],
  ['email-delivery', 'fanout'],
  ['production', 'scheduler'],
  ['load-envelope', 'scheduler'],
  ['tanstack-db', 'socket'],
  ['event-stream', 'log'],
  ['storage', 'log'],
  ['retention', 'log'],
  ['recurring-billing', 'schedule'],
  ['account-concurrency', 'semaphore-queue'],
  ['guarantees', 'outbox'],
  ['retries', 'fanout'],
  ['transforms', 'routing'],
  ['vite', 'routing'],
  ['migrations', 'log'],
  ['lint', 'broken-clock'],
  ['tenet', 'coupling'],
]);

const captions = new Map([
  ['getting-started', 'Run a durable job and fetch its result with a Worker.'],
  [
    'compositions/event-stream',
    'Keep one log. Let each reader choose where to resume.',
  ],
  [
    'integrations/vite',
    'Wire RPC transforms into Worker bindings at build time.',
  ],
  ['transforms', 'Add retries, timeouts and tracing to typed RPC calls.'],
  ['storage', 'Evolve SQLite tables with reversible migrations.'],
  ['lint', 'Catch alarm, storage and migration mistakes before deployment.'],
  ['tenet', 'Catch incompatible RPC changes before they break a deployment.'],
  ['primitives/machine', 'Run an XState machine inside a Durable Object.'],
  [
    'internals/machine',
    'See how each event saves the snapshot and timers together.',
  ],
  ['reference/identity', 'Tell one job apart from its retries.'],
  [
    'reference/guarantees',
    'Know what survives a crash and which effects can repeat.',
  ],
  ['reference/lifecycle', 'Observe each stage of a durable operation.'],
  [
    'reference/load-envelope',
    'Plan capacity for work on a single Durable Object.',
  ],
  [
    'reference/memoization',
    'Reuse saved results across attempts of the same job.',
  ],
  [
    'reference/retention',
    'Decide when to remove settled work and its history.',
  ],
  [
    'reference/retries',
    'Control backoff, attempt limits and terminal failures.',
  ],
  [
    'reference/tracing',
    'Follow a durable call through local development logs.',
  ],
]);

export function figureCard(entry: Blueprint, section: string): Card {
  const number = String(entry.figure).padStart(2, '0');

  return {
    title: section === 'Internals' ? `${entry.name} internals` : entry.name,
    description: entry.summary,
    illustration: entry.slug,
    section: `Fig. ${number}  /  ${section}`,
  };
}

export async function pageCard(page: Page): Promise<Card> {
  if (page.url === '/') {
    return homeCard;
  }

  const path = page.url.slice(1, -1);
  const [group, slug] = path.split('/');
  const section = await getPageSection(page);
  const entry = blueprints.find((item) => item.slug === slug);

  if (entry && group === 'internals') {
    return figureCard(entry, 'Internals');
  }

  if (entry && group === 'primitives') {
    const experimental = section === 'Experimental primitives';

    return figureCard(
      entry,
      experimental ? 'Experimental primitive' : 'Primitive'
    );
  }

  let label = section ?? 'Documentation';

  if (path === 'tenet') {
    label = 'Static analysis';
  } else if (group === 'reference') {
    label = 'API reference';
  } else if (group === 'compositions') {
    label = 'Composition guide';
  } else if (group === 'getting-started') {
    label = 'Quickstart';
  }

  return {
    title: page.title,
    section: label === page.title ? 'Documentation' : label,
    description: captions.get(path) ?? page.description,
    illustration: relatedArt.get(slug) ?? relatedArt.get(group) ?? 'alarms',
  };
}

/** Describes a card image by the text drawn on it. */
export function altTags({ title, description }: Card): HeadElement[] {
  const content = [title.replace(/\.$/u, ''), description]
    .filter(Boolean)
    .join('. ');

  return [
    { tag: 'meta', attrs: { property: 'og:image:alt', content } },
    { tag: 'meta', attrs: { name: 'twitter:image:alt', content } },
  ];
}
