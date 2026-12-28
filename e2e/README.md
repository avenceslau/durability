# Temporary Cloudflare example

From the repo root on Unix (Node 22.22.3+ on 22.x or 24.11.1+ on 24.x, pnpm 10):

```sh
pnpm install --frozen-lockfile
pnpm --filter durability... run build
pnpm --dir e2e install --frozen-lockfile
pnpm --dir e2e test       # offline: Miniflare/SQLite, billing fixtures, cleanup
pnpm --dir e2e typecheck
pnpm --dir e2e lint
```

**Live only with explicit approval.** Use a dedicated test account with workers.dev already configured, SQLite Durable Objects and custom CPU limits available. Supply `CLOUDFLARE_ACCOUNT_ID` (32 lowercase hex digits) and an account-scoped `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit and required account/subdomain reads) through the shell's secret manager. Don't paste secrets into commands or logs. No profile login or `.env` needed.

```sh
pnpm e2e getting-started
```

This creates `durability-<stage>` on workers.dev with previews off, a 50 ms CPU limit per invocation and a temporary bearer secret. One POST must return 202 and its unique ID; at most 12 GETs check the stored three-word result within 30 seconds. No POST retries: DNS or route propagation can fail a run. Unauthorized traffic can still incur Worker charges. Alchemy output is suppressed; a failed assertion fails deploy.

Destroy runs even after a failed deploy. On interruption let the current CLI finish (each command times out after three minutes, then gets ten seconds to exit before forced termination) and wait for cleanup. If interrupted again or destroy fails, **keep this checkout** and run the printed `pnpm e2e destroy <stage>` with the same account after the original process stops. Only a recorded run can be retried. Keep ignored `e2e/.alchemy/` and `e2e/.runs/` private: local state can contain secrets. A hard kill or failure before state is written can leave resources; verify the exact Worker and namespace with the account owner. Never adopt or bulk-delete.

## Optional spending guard

`e2e/budget/limits.ts` defaults to `{}`: **no billing request**. To require existing limits, set either or both positive whole US-cent ceilings, e.g. `{ workersCents: 500, durableObjectsCents: 100 }`. Ask the account owner to arrange policies separately; grant Account → Billing → Read, not Edit. The harness only reads the [spend policy list](https://developers.cloudflare.com/billing/manage/spend-management/cli/#list-and-inspect-policies) for the deployment account. Each configured product needs an enabled `usage_block` at or below its ceiling. Alerts don't qualify. Unverified checks stop deployment, never recovery.

These are **shared account billing-period policies**, not a per-run cap or remaining-balance check. Other apps can be blocked. Reporting and enforcement lag; fees and other products are separate. [Workers](https://developers.cloudflare.com/workers/platform/spend-management/) covers requests and CPU. [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/spend-management/) excludes stored data charges; in-flight work, open sockets and legacy KV operations can continue, and alarms may be delayed.

## Add a fixture

Copy `e2e/getting-started/` to `e2e/<name>/`. Point `worker.ts` at the example and keep the auth gate. Adapt `check.ts` with bounded assertions, then import its check under a new name and add `[name, { main: './<name>/worker.ts', check: newCheck }]` to `fixtures.ts`. The stack expects `JOBS` → SQLite `Jobs`; for different bindings update `alchemy.run.ts` per fixture. Update the copied `worker.test.ts` entry point to `./<name>/worker.ts` (relative to `e2e/`) and adapt its local bindings and assertions. Run the offline steps, then request approval for `pnpm e2e <name>`.
