# Bounded semaphore checks

[Durable pending demand](pending-demand.md) is a design proposal. The checks below cover the current request/reply protocol, not the proposed callbacks.

From the repository root with Node.js 22.19 or later (quote the glob so the checker runs every file):

```sh
npx --yes tla@0.0.22 -frame -noTE 'packages/durability/specs/semaphore/*.tla.ts'
```

`capacity`, `unknown-debt` and `settlement` call production [capacity arithmetic](../../src/semaphore/capacity.ts). The surrounding protocol steps and the other specs are abstractions, not executions of SQLite, alarms or RPC. The paired TypeScript regressions exercise those implementations.

- **Capacity:** One [allocation round](../../src/semaphore/round.ts) after reports and reclaim, 0–3 existing permits of each kind, 0–3 per budget and demand 1–3. Shared and split ceilings allow inherited excess but not increases. Each pass respects its partition and uses available room. [Limit reduction tests](../../src/semaphore/index.test.ts#L523).
- **Unknown debt:** One [unknown lease report](../../src/semaphore/leases.ts#L66), drawn 0–3, released 0–1, debt capped at two. Demand 1–2, grant and lease budgets two each. Charge once across both passes, not in the next round without a report. [Strict-mode regression](../../src/semaphore/index.test.ts#L660).
- **Settlement:** Disable issuance with one two-permit lease, 0–2 draws, pool limit three and group limit two. An optional same- or other-group request can interleave with [retirement and release](../../src/semaphore/leases.ts#L66). Keep full footprint until confirmation, then count draws until release and eventually settle. [Disabled holder test](../../src/semaphore/channels.test.ts#L132).
- **Paging:** [Queue requests](../../src/semaphore/queue/requests.ts#L106) must satisfy the [protocol limits](../../src/semaphore/protocol.ts#L30) and eventually cover stable ordered demand/grant/lease lists of 100/200/200, 101/201/201 or 200/401/601. Start on page zero or one, with at most one failed request. No fairness claim beyond the oldest 200 items. [Blocked first page and report rotation tests](../../src/semaphore/queue.test.ts#L148).
- **Delivery:** [Lease receipt](../../src/semaphore/queue/claims.ts#L213) with −1, 0, 5, 30 or 31 seconds left, a one-permit group and one optional late refresh. No unsafe draw or revival; eventually draw or return the reservation and admit by grant once available. [Short and expired deliveries](../../src/semaphore/queue.test.ts#L411), [late refresh](../../src/semaphore/queue.test.ts#L768).
- **Provisioning:** [Budget validation](../../src/semaphore/provisioning.ts#L45) at limit three, `under` and `over`, eight inputs spanning negative, zero, integer, absolute fraction, fractional ratio, unsafe integer, ratio overflow and maximum safe integer. Check exact acceptance, readable counts and the last grant permit. [Validation tests](../../src/semaphore/index.test.ts#L100), [reserve test](../../src/semaphore/index.test.ts#L481).

Only progress properties assume weak fairness for the marked actions: continuously enabled delivery, retry, successful rounds, reports and work completion eventually run. Permanent response loss, silent clients, arbitrary churn and clock skew are outside these bounds.
