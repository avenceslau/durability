import { buildSync } from 'esbuild';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Response, type Request } from 'miniflare';

const issuer = 'https://test-team.cloudflareaccess.com';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const signingKey = await exportJWK(publicKey);

export function assertion(audience: string, expires = '5m', team = issuer) {
  const jwt = new SignJWT()
    .setProtectedHeader({ alg: 'RS256', kid: 'local' })
    .setIssuer(team)
    .setAudience(audience);

  if (expires) {
    jwt.setExpirationTime(expires);
  }

  return jwt.sign(privateKey);
}

export function worker(name = 'cache', secondsAhead = 0) {
  const bundle = buildSync({
    entryPoints: ['worker/index.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    inject: secondsAhead ? ['test/clock.ts'] : [],
    define: {
      secondsAhead: String(secondsAhead),
      caches: name === 'no-cache' ? 'undefined' : 'caches',
    },
  });

  return {
    name,
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-07-01',
    routes: [`${name}.test/*`],
    bindings: {
      ACCESS_ISSUER: issuer,
      ACCESS_READ_AUD: 'reader',
      ACCESS_PUBLISH_AUD: 'writer',
      CACHE_NAMESPACE: 'fixture',
    },
    r2Buckets: { RESULTS: 'shared' },
    outboundService(request: Request) {
      if (request.url !== `${issuer}/cdn-cgi/access/certs`) {
        throw new Error('Unexpected outbound request');
      }

      return Response.json({ keys: [{ ...signingKey, kid: 'local' }] });
    },
  };
}
