import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { createAuthClient } from 'better-auth/client';
import { emailOTPClient } from 'better-auth/client/plugins';
import { getMigrations } from 'better-auth/db/migration';
import { createTestHarness } from 'wrangler';
import { schema } from '../src/user/schema.ts';
import type { IdentityDO, TestMailbox, UserDO } from './worker.ts';
import config from './wrangler.json' with { type: 'json' };

const origin = 'http://localhost:8787';
const routing = randomBytes(32).toString('hex');

const harness = createTestHarness({
  root: './tests',
  workers: [
    {
      config: {
        ...config,
        vars: { SECRET: randomBytes(32).toString('hex'), ROUTING: routing },
      },
    },
  ],
});

interface Env {
  USERS: DurableObjectNamespace<UserDO>;
  IDENTITIES: DurableObjectNamespace<IdentityDO>;
  MAIL: Service<TestMailbox>;
}

let env: Env;

before(async () => {
  await harness.listen();
  env = await harness.getWorker<Env>().getEnv();
});

after(async () => harness.close());

function identity(email: string) {
  const name = createHmac('sha256', routing)
    .update(`email:${email}`)
    .digest('base64');

  return env.IDENTITIES.getByName(name);
}

function browser(cookies = new Map<string, string>()) {
  const client = createAuthClient({
    baseURL: origin,
    plugins: [emailOTPClient()],
    fetchOptions: {
      customFetchImpl: async (url, options) => {
        const headers = new Headers(options?.headers);
        headers.set('origin', origin);
        headers.set(
          'cookie',
          [...cookies].map(([key, value]) => `${key}=${value}`).join('; ')
        );

        const response = await harness.getWorker().fetch(String(url), {
          method: options?.method ?? 'GET',
          headers: [...headers],
          body: options?.body?.toString() ?? null,
        });

        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(';')[0];
          assert.ok(pair);
          const separator = pair.indexOf('=');
          cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
        }

        return new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: [...response.headers],
        });
      },
    },
  });

  return { client, cookies };
}

async function send(email: string) {
  const challenge = await browser().client.emailOtp.sendVerificationOtp({
    email,
    type: 'sign-in',
  });

  assert.ifError(challenge.error);
  const otp = await env.MAIL.take(email.toLowerCase());
  assert.ok(otp);

  return otp;
}

async function login(email: string) {
  const account = browser();
  const otp = await send(email);
  const signIn = await account.client.signIn.emailOtp({ email, otp });
  assert.ifError(signIn.error);
  assert.ok(signIn.data);

  return { ...account, id: signIn.data.user.id };
}

async function assertNoSession(client: ReturnType<typeof browser>['client']) {
  const session = await client.getSession();
  assert.ifError(session.error);
  assert.equal(session.data, null);
}

async function pendingSignup(email: string) {
  const otp = await send(email);
  const directory = identity(email);
  const claim = await directory.claim();
  assert.ok(claim?.expiresAt);
  assert.equal(await directory.cleanupTime(), claim.expiresAt);
  const user = env.USERS.getByName(claim.owner);

  return { otp, directory, claim, user };
}

test('rejects cross-origin challenges and unsupported operations before placement', async () => {
  const email = 'blocked@example.test';
  const worker = harness.getWorker();
  const url = `${origin}/api/auth/email-otp/send-verification-otp`;
  const body = JSON.stringify({ email, type: 'sign-in' });

  const crossOrigin = await worker.fetch(url, {
    method: 'POST',
    headers: { origin: 'https://other.example.test' },
    body,
  });

  assert.equal(crossOrigin.status, 403);

  const malformed = await worker.fetch(url, {
    method: 'POST',
    headers: { origin },
    body: '{',
  });

  assert.equal(malformed.status, 400);

  const invalid = await worker.fetch(url, {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ email, type: 'change-email' }),
  });

  assert.equal(invalid.status, 400);

  const unsupported = await worker.fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin },
    body,
  });

  assert.equal(unsupported.status, 404);
  assert.equal(await identity(email).claim(), undefined);
});

test('schema matches Better Auth SQLite migrations', async () => {
  const database = new DatabaseSync(':memory:');

  try {
    const migrations = await getMigrations({ database });
    assert.equal(await migrations.compileMigrations(), schema);
  } finally {
    database.close();
  }
});

test('two awaited Kysely adapter writes roll back together', async () => {
  const counts = await env.USERS.getByName('probe').rollback();
  assert.equal(counts?.users, 0);
  assert.equal(counts?.accounts, 0);
});

test('concurrent challenges converge and one OTP can create only one session', async () => {
  const email = 'race@example.test';

  const challenges = await Promise.all(
    [email, email.toUpperCase()].map((address) =>
      browser().client.emailOtp.sendVerificationOtp({
        email: address,
        type: 'sign-in',
      })
    )
  );

  for (const challenge of challenges) {
    assert.ifError(challenge.error);
  }

  const claim = await identity(email).claim();
  assert.ok(claim);
  const otp = await env.MAIL.take(email);
  assert.ok(otp);

  const attempts = await Promise.all(
    [browser(), browser()].map(({ client }) =>
      client.signIn.emailOtp({ email, otp })
    )
  );

  assert.equal(
    attempts.filter((result) => result.data?.user.id === claim.owner).length,
    1
  );
  assert.equal(
    attempts.filter((result) => result.error?.status === 400).length,
    1
  );
  assert.equal((await env.USERS.getByName(claim.owner).counts())?.sessions, 1);
  assert.equal((await identity(email).claim())?.state, 'active');
});

test('mixed or forged routing cookies fail and logout revokes only the current session', async () => {
  const email = 'alice@example.test';
  const first = await login(email);
  const independent = await login(email);
  assert.equal(first.id, independent.id);
  assert.equal(await identity(email).routes(), 4);
  const other = await login('bob@example.test');
  assert.notEqual(first.id, other.id);
  const mixed = browser(new Map(first.cookies));
  const route = other.cookies.get('durability-route');
  assert.ok(route);
  mixed.cookies.set('durability-route', route);
  await assertNoSession(mixed.client);
  const forged = browser(new Map(first.cookies));
  forged.cookies.set('durability-route', `${first.id}.invalid`);
  await assertNoSession(forged.client);
  assert.equal((await first.client.getSession()).data?.user.id, first.id);
  const replay = browser(new Map(first.cookies));
  assert.ifError((await first.client.signOut()).error);
  await assertNoSession(replay.client);
  assert.equal(replay.cookies.get('better-auth.session_token'), '');
  assert.equal(replay.cookies.get('durability-route'), '');
  assert.equal((await other.client.getSession()).data?.user.id, other.id);
  assert.equal((await independent.client.getSession()).data?.user.id, first.id);
  assert.equal(await identity(email).routes(), 4);
});

test('logout clears local cookies even when the route is missing or malformed', async () => {
  const account = await login('missing-route@example.test');
  assert.ok(account.cookies.get('better-auth.session_token'));

  await Promise.all(
    [undefined, 'malformed'].map(async (route) => {
      const { client, cookies } = browser(new Map(account.cookies));
      cookies.delete('durability-route');

      if (route) {
        cookies.set('durability-route', route);
      }

      const logout = await client.signOut();
      assert.equal(logout.data?.success, true);
      assert.equal(cookies.get('better-auth.session_token'), '');
      assert.equal(cookies.get('durability-route'), '');
    })
  );
});

test('verified OTP users can set and reset a password, revoking previous sessions', async () => {
  const email = 'password@example.test';
  const { client } = browser();
  const password = 'first-password';
  const replacement = 'replacement-password';

  assert.ifError((await client.emailOtp.requestPasswordReset({ email })).error);
  assert.equal(await env.MAIL.take(email), undefined);
  assert.equal(await identity(email).claim(), undefined);

  const account = await login(email);
  assert.equal(
    (await account.client.getSession()).data?.user.emailVerified,
    true
  );

  async function changePassword(next: string) {
    assert.ifError(
      (await client.emailOtp.requestPasswordReset({ email })).error
    );
    const otp = await env.MAIL.take(email);
    assert.ok(otp);

    const reset = await client.emailOtp.resetPassword({
      email,
      otp,
      password: next,
    });

    assert.ifError(reset.error);
  }

  await changePassword(password);
  await assertNoSession(account.client);
  const signedIn = await client.signIn.email({ email, password });
  assert.equal(signedIn.data?.user.id, account.id);
  assert.equal((await client.getSession()).data?.user.id, account.id);
  await changePassword(replacement);
  await assertNoSession(client);
  assert.equal(
    (await client.signIn.email({ email, password })).error?.status,
    401
  );
  const updated = await client.signIn.email({ email, password: replacement });
  assert.equal(updated.data?.user.id, account.id);
});

test('abandoned signup drops its database and an expired request cannot recreate it', async (context) => {
  const email = 'abandoned@example.test';
  const { otp, directory, claim, user } = await pendingSignup(email);
  assert.equal((await user.counts())?.codes, 1);
  await directory.interrupt('pending');
  await context.waitFor(async () => {
    assert.equal(await directory.claim(), undefined);
  });
  assert.equal(await user.counts(), null);
  const delayed = await user.handleAuthRequest(new Request(origin), 0);
  assert.equal(delayed.status, 401);
  assert.equal(await user.counts(), null);
  assert.equal(
    (await browser().client.signIn.emailOtp({ email, otp })).error?.status,
    401
  );
  assert.notEqual((await login(email)).id, claim.owner);
});

test('alarm recovers a committed signup whose response never reached the identity', async (context) => {
  const email = 'committed@example.test';
  const { otp, directory, claim, user } = await pendingSignup(email);

  const request = new Request(`${origin}/api/auth/sign-in/email-otp`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, otp }),
  });

  const response = await user.handleAuthRequest(request, claim.expiresAt);
  assert.equal(response.status, 200);
  assert.equal((await user.counts())?.users, 1);
  assert.equal((await directory.claim())?.state, 'pending');
  await directory.interrupt('pending');
  await context.waitFor(async () => {
    assert.equal((await directory.claim())?.state, 'active');
  });
  assert.equal((await directory.claim())?.owner, claim.owner);
  assert.equal((await login(email)).id, claim.owner);
});

test('interrupted deletion, stale retries and address reuse cannot transfer ownership', async () => {
  const email = 'recycle@example.test';
  const first = await login(email);
  const directory = identity(email);
  await directory.interrupt('deleting');
  const second = await login(email);
  assert.notEqual(first.id, second.id);
  assert.equal((await first.client.getSession()).error?.status, 401);

  const admin = await harness
    .getWorker<Env, typeof import('./worker.ts')>()
    .getExport();

  assert.equal(await admin.removeUser(email.toUpperCase(), first.id), false);
  await directory.recover();
  assert.equal((await directory.claim())?.owner, second.id);
  assert.equal((await second.client.getSession()).data?.user.id, second.id);
  assert.equal(await admin.removeUser(email.toUpperCase(), second.id), true);
  assert.equal(await directory.claim(), undefined);
  assert.equal((await second.client.getSession()).error?.status, 401);
});
