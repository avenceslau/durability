# @durability/better-auth

Private workspace integration for Better Auth **1.7.30** on Cloudflare Workers. It supports email OTP signup/sign-in, reading a session and signing out. Password login and OTP password enrollment/reset are optional. It does not expose a general uniqueness API or proxy arbitrary Better Auth handlers.

## Worker

Install the workspace package alongside `better-auth@1.7.30`, `durability` and `hono`. Provide two independent random secrets (at least 32 characters each) and a delivery function. Keep the routing key stable: changing it without migrating the identity mappings can create a second account for the same address.

```ts
import { defineAuth, type AuthBindings } from '@durability/better-auth';

interface Env extends AuthBindings {
  AUTH_SECRET: string;
  ROUTING_SECRET: string;
  MAIL: {
    sendCode(email: string, otp: string, purpose: string): Promise<void>;
  };
}

const auth = defineAuth<Env>({
  origin: 'https://app.example.com',
  secret: (env) => env.AUTH_SECRET,
  routingSecret: (env) => env.ROUTING_SECRET,
  sendVerificationOTP: ({ email, otp, type }, env) =>
    env.MAIL.sendCode(email, otp, type),
  password: true,
});

export const { UserDO, IdentityDO } = auth;
export default auth.app;
```

`MAIL` above is an application-provided service binding. Delivery runs inside the user object and is awaited. Do not log the OTP, call back into the same objects or wait for slow background work. For a larger Hono app, mount with `app.route('/', auth.app)`. Use an HTTPS origin without a trailing slash; `http://localhost:8787` is also allowed for local development. POSTs must include the configured Origin.

Add the following to the Worker's Wrangler configuration, merging the migration with your own history. Both classes use SQLite-backed namespaces. With Vite, use `cloudflare()` from `@cloudflare/vite-plugin` and the same Worker entry. No auth-specific transform or generated entrypoint is needed. See `tests/vite.config.ts` for the local build.

```json
{
  "compatibility_date": "2026-07-07",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [
      { "name": "USERS", "class_name": "UserDO" },
      { "name": "IDENTITIES", "class_name": "IdentityDO" }
    ]
  },
  "migrations": [
    { "tag": "auth-v1", "new_sqlite_classes": ["UserDO", "IdentityDO"] }
  ]
}
```

## Same-origin browser

```ts
import { createAuthClient } from 'better-auth/client';
import { emailOTPClient } from 'better-auth/client/plugins';

const client = createAuthClient({ plugins: [emailOTPClient()] });
const email = 'reader@example.test';
await client.emailOtp.sendVerificationOtp({ email, type: 'sign-in' });
// Collect the code from the user in a separate step.
await client.signIn.emailOtp({ email, otp });
const session = await client.getSession();
await client.signOut();
```

Check each client's `error` before proceeding. OTP sign-in verifies the address before creating a user. With `password: true`, an existing verified user can set their first password or replace it:

```ts
await client.emailOtp.requestPasswordReset({ email });
await client.emailOtp.resetPassword({ email, otp, password });
await client.signIn.email({ email, password });
```

The reset code has a different purpose (`forget-password`) from a sign-in code. Reset revokes prior sessions. There is no password-first signup, verification link, email change, OAuth, account linking or arbitrary plugin support.

## Storage and failure handling

- An HMAC of `email:` plus the trimmed, lowercased address names an `IdentityDO`. Its synchronous `storage.kv` holds one pending, active or deleting claim. This is not Workers KV. No singleton, static shards, D1 or Queues are required.
- A challenge allocates a random UUID. That UUID is both the immutable `UserDO` name and Better Auth user ID. Durability migrates its SQLite database lazily. Better Auth uses Kysely; its adapter transaction callback runs inside `storage.transaction`, not SQL `BEGIN` or a general Kysely transaction implementation.
- Pending signup has a five-minute hashed OTP and a cleanup alarm with 30 seconds of grace. The alarm or next request checks for a committed user before dropping an abandoned database. Expired pending requests cannot reopen it. A lost login response may require another code and leave a valid session behind; session issuance is not exactly once.
- A signed HttpOnly routing cookie selects the user directly for session reads and logout. It never authenticates the request: Better Auth must validate its own session cookie in that database. If the route is missing or invalid, logout clears the browser cookies but cannot revoke the server-side session without knowing which object owns it.
- For **trusted server code only**, `await auth.removeUser(env, email, expectedUserId)` checks the current UUID before deleting. Authorize the caller separately. An interrupted deletion resumes on the alarm or next email request. The old object retains a deletion marker and empty schema to reject late calls. A reused address gets a new UUID. This is not an atomic transaction across objects: existing sessions can still work until the user object processes deletion.

This is a local integration slice, not production hardening. Add abuse controls before allocating identities or delivering mail, including per-source limits and protection against account enumeration. Requests serialize per identity and per user with `blockConcurrencyWhile` (30-second runtime limit). No global sweep runs if alarm retries are exhausted. The integration does not forward arbitrary headers, query options, profile fields or callback URLs. Validate password hashing CPU and memory against your Worker limits.

## Local checks and schema

From the repository root with Node 22.23.5 and Corepack:

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts
cd packages/better-auth
corepack pnpm schema
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm build
corepack pnpm test
corepack pnpm test:vite
```

`schema` compiles Better Auth's empty SQLite schema using Node SQLite into `src/user/schema.ts`. Review that diff; it is the initial migration, **not** an upgrade planner. Before changing an applied schema, preserve the original SQL and append a separate Durability migration. The tests compare the snapshot with Better Auth, exercise the official client against local workerd and accelerate alarm deadlines. The local mailbox, inspection RPCs and interrupted-state fixtures in `tests/` are test-only. Never deploy the test Worker.
