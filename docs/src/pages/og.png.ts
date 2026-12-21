import { homeCard, renderCard } from './og/_card';

export const prerender = true;

export async function GET() {
  return new Response(await renderCard(homeCard), {
    headers: { 'Content-Type': 'image/png' },
  });
}
