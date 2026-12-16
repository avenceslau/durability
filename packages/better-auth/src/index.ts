import { getCookies, parseSetCookieHeader } from 'better-auth/cookies';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import * as v from 'valibot';
import { IdentityDO, type AuthBindings } from './identity/index.js';
import {
  minimumSecretLength,
  UserDatabase,
  type AuthOptions,
} from './user/index.js';

export type { AuthBindings, AuthOptions };

const challenge = '/api/auth/email-otp/send-verification-otp';
const verify = '/api/auth/sign-in/email-otp';
const passwordLogin = '/api/auth/sign-in/email';
const requestReset = '/api/auth/email-otp/request-password-reset';
const reset = '/api/auth/email-otp/reset-password';
const session = '/api/auth/get-session';
const logout = '/api/auth/sign-out';

const maximumEmailLength = 254;
const maximumPasswordLength = 128;

const address = v.pipe(
  v.string(),
  v.trim(),
  v.toLowerCase(),
  v.maxLength(maximumEmailLength),
  v.email()
);

const otp = v.pipe(v.string(), v.regex(/^\d{6}$/));
const password = v.pipe(v.string(), v.maxLength(maximumPasswordLength));

const endpoints = [
  {
    path: challenge,
    operation: 'challenge',
    schema: v.object({ email: address, type: v.literal('sign-in') }),
  },
  {
    path: verify,
    operation: 'verify',
    schema: v.object({ email: address, otp }),
  },
] as const;

const passwordEndpoints = [
  {
    path: passwordLogin,
    operation: 'password',
    schema: v.object({ email: address, password }),
  },
  {
    path: requestReset,
    operation: 'password',
    schema: v.object({ email: address }),
  },
  {
    path: reset,
    operation: 'password',
    schema: v.object({ email: address, otp, password }),
  },
] as const;

async function identityName(secret: string, email: string) {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`email:${email}`)
  );

  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

export interface Auth<Env extends AuthBindings> {
  app: Hono<{ Bindings: Env }>;
  UserDO: new (ctx: DurableObjectState, env: Env) => UserDatabase<Env>;
  IdentityDO: typeof IdentityDO;
  removeUser(env: Env, email: string, expectedUserId: string): Promise<boolean>;
}

export function defineAuth<Env extends AuthBindings>(
  options: AuthOptions<Env>
): Auth<Env> {
  const { origin } = options;
  const url = new URL(origin);
  const secure = url.protocol === 'https:';
  const local = url.protocol === 'http:' && url.hostname === 'localhost';

  if (origin !== url.origin || (!secure && !local)) {
    throw new Error('Use an HTTPS origin or http://localhost without a path');
  }

  function routingSecret(env: Env) {
    const secret = options.routingSecret(env);

    if (
      !secret ||
      secret.length < minimumSecretLength ||
      secret === options.secret(env)
    ) {
      throw new Error(
        `Provide a separate routing secret of at least ${minimumSecretLength} characters`
      );
    }

    return secret;
  }

  const routeCookie = secure ? '__Host-durability-route' : 'durability-route';
  const authCookies = getCookies({ baseURL: origin });

  const cookie = {
    secure,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60,
  } as const;

  const app = new Hono<{ Bindings: Env }>();
  app.use('/api/auth/*', bodyLimit({ maxSize: 4096 }));
  app.use('/api/auth/*', async (context, next) => {
    if (
      context.req.method === 'POST' &&
      context.req.header('origin') !== origin
    ) {
      return context.body(null, 403);
    }

    await next();
    context.header('Cache-Control', 'no-store');
  });

  const routes = options.password
    ? [...endpoints, ...passwordEndpoints]
    : endpoints;

  for (const { path, schema, operation } of routes) {
    app.post(path, async (context) => {
      const body = await context.req.json().catch((error) => {
        if (error instanceof SyntaxError) {
          return null;
        }

        throw error;
      });

      const parsed = v.safeParse(schema, body);

      if (!parsed.success) {
        return context.body(null, 400);
      }

      const secret = routingSecret(context.env);
      const name = await identityName(secret, parsed.output.email);
      const identity = context.env.IDENTITIES.getByName(name);

      const request = new Request(origin + path, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(parsed.output),
      });

      const { response, owner } = await identity.route(request, operation);

      if (!owner && path === requestReset) {
        return context.json({ success: true });
      }

      context.res = new Response(response.body, response);
      const signingIn = path === verify || path === passwordLogin;

      if (signingIn && response.ok && owner) {
        await setSignedCookie(context, routeCookie, owner, secret, cookie);
      }

      return context.res;
    });
  }

  app.on(['GET', 'POST'], [session, logout], async (context) => {
    const signingOut = context.req.path === logout;

    if (context.req.method !== (signingOut ? 'POST' : 'GET')) {
      return context.body(null, 405);
    }

    const secret = routingSecret(context.env);
    const id = await getSignedCookie(context, secret, routeCookie);

    if (!id && signingOut) {
      for (const { name } of Object.values(authCookies)) {
        deleteCookie(context, name, { path: '/', secure });
      }

      deleteCookie(context, routeCookie, { path: '/', secure });

      return context.json({ success: true });
    }

    if (!id) {
      return context.json(null);
    }

    const user = context.env.USERS.getByName(id);

    const request = new Request(origin + (signingOut ? logout : session), {
      method: context.req.method,
      headers: { origin, cookie: context.req.header('cookie') ?? '' },
    });

    const response = await user.handleAuthRequest(request);
    context.res = new Response(response.body, response);

    if (!response.ok) {
      return context.res;
    }

    const updates = parseSetCookieHeader(
      response.headers.getSetCookie().join(', ')
    );

    const token = updates.get(authCookies.sessionToken.name);

    if (signingOut || (token && (!token.value || token['max-age'] === 0))) {
      deleteCookie(context, routeCookie, { path: '/', secure });
    } else if (token) {
      await setSignedCookie(context, routeCookie, id, secret, cookie);
    }

    return context.res;
  });

  class UserDO extends UserDatabase<Env> {
    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env, options);
    }
  }

  return {
    app,
    UserDO,
    IdentityDO,
    async removeUser(env, email, expectedUserId) {
      const normalized = v.parse(address, email);
      const name = await identityName(routingSecret(env), normalized);

      return env.IDENTITIES.getByName(name).removeUser(expectedUserId);
    },
  };
}
