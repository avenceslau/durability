import type { R2Bucket } from '@cloudflare/workers-types';
import { createMiddleware } from 'hono/factory';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export type TenetCache = {
  Bindings: {
    RESULTS: R2Bucket;
    CACHE_NAMESPACE: string;
    ACCESS_ISSUER: string;
    ACCESS_READ_AUD: string;
    ACCESS_PUBLISH_AUD: string;
  };
};

let team: string | undefined;
let keys: ReturnType<typeof createRemoteJWKSet> | undefined;

export const authenticate = (
  audience: 'ACCESS_READ_AUD' | 'ACCESS_PUBLISH_AUD'
) =>
  createMiddleware<TenetCache>(async (context, next) => {
    context.header('Cache-Control', 'private, no-store');

    const {
      ACCESS_ISSUER: issuer,
      ACCESS_READ_AUD: readAudience,
      ACCESS_PUBLISH_AUD: publishAudience,
      CACHE_NAMESPACE,
    } = context.env;

    const assertion = context.req.header('Cf-Access-Jwt-Assertion');

    if (
      !issuer ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      !readAudience ||
      !publishAudience ||
      readAudience === publishAudience ||
      !CACHE_NAMESPACE ||
      !/^[a-z0-9-]{1,63}$/.test(CACHE_NAMESPACE)
    ) {
      return context.body(null, 503);
    }

    if (!assertion) {
      return context.body(null, 401);
    }

    if (!keys || team !== issuer) {
      keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
      team = issuer;
    }

    try {
      await jwtVerify(assertion, keys, {
        issuer,
        audience: context.env[audience],
        algorithms: ['RS256'],
        requiredClaims: ['exp'],
      });
    } catch {
      return context.body(null, 401);
    }

    await next();
  });
