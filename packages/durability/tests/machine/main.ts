export { ReviewObject } from './worker';

export default {
  fetch: () => new Response(null, { status: 404 }),
} satisfies ExportedHandler;
