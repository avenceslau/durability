import { getOgImagePages } from '@cloudflare/nimbus-docs/runtime';
import type { APIRoute, GetStaticPaths } from 'astro';
import { blueprints } from '../../blueprints/catalog';
import { renderCard } from './_card';
import { type Card, figureCard, pageCard, playgroundCard } from './_content';

export const prerender = true;

export const getStaticPaths = (async () => {
  const pages = await getOgImagePages();

  const guides = await Promise.all(
    Object.entries(pages).map(async ([slug, page]) => ({
      params: { slug },
      props: await pageCard(page),
    }))
  );

  const drawings = blueprints.map((entry) => ({
    params: { slug: `blueprints/${entry.slug}.png` },
    props: figureCard(entry, 'Interactive blueprint'),
  }));

  if (process.env.TENET_PLAYGROUND === '1') {
    guides.push({
      params: { slug: 'tenet/playground.png' },
      props: playgroundCard,
    });
  }

  return [...guides, ...drawings];
}) satisfies GetStaticPaths;

export const GET: APIRoute<Card> = async ({ props }) =>
  new Response(await renderCard(props), {
    headers: { 'Content-Type': 'image/png' },
  });
