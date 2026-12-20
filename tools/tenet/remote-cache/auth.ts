import type { KVNamespace } from '@cloudflare/workers-types';
import { createMiddleware } from 'hono/factory';
import { timingSafeEqual } from 'hono/utils/buffer';
import { tokenPattern } from './protocol.ts';

export type Cache = {
  Bindings: {
    RESULTS: KVNamespace;
    TOKEN: string;
  };
};

export const authenticate = createMiddleware<Cache>(async (context, next) => {
  context.header('Cache-Control', 'private, no-store');

  const token = context.env.TOKEN;
  const authorization = context.req.header('Authorization') ?? '';

  if (
    !token ||
    !tokenPattern.test(token) ||
    !(await timingSafeEqual(authorization, `Bearer ${token}`))
  ) {
    return context.body(null, 401);
  }

  await next();
});
