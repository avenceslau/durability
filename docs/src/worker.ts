import { docsOrigin } from './site.ts';

const canonicalHost = new URL(docsOrigin).hostname;
const redirectedHosts = new Set(['shirei.dev', `www.${canonicalHost}`]);

type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
};

export default {
  fetch(request: Request, env: Env): Promise<Response> | Response {
    const url = new URL(request.url);

    if (redirectedHosts.has(url.hostname)) {
      url.protocol = 'https:';
      url.hostname = canonicalHost;
      url.port = '';

      return Response.redirect(url.href, 308);
    }

    return env.ASSETS.fetch(request);
  },
};
