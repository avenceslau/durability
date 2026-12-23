import { renderCard } from './og/_card';
import { homeCard } from './og/_content';

export const prerender = true;

export async function GET() {
  return new Response(await renderCard(homeCard), {
    headers: { 'Content-Type': 'image/png' },
  });
}
