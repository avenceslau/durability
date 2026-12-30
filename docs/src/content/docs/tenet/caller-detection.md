---
title: Caller detection
description: Trace Wrangler bindings, distinguish confirmed failures from potential ones and interpret incomplete coverage.
---

A binding tells you which service a Worker **can** call. A call site shows where the code invokes a method, not whether that line runs in production. Tenet uses both to assess a rolling deployment.

## What Tenet recognizes

With the relevant service and Durable Object bindings in Wrangler, Tenet can follow direct access, chained stub lookups and local variables:

```ts
await env.CATALOG.lookup('book');

const cart = env.CARTS.get(env.CARTS.idFromName('alice'));
await cart.add('book');
```

A Durable Object that the same Worker reaches through `exports.Cart` or `ctx.exports.Cart` needs no binding. Reports name it `exports.Cart`. Tenet doesn't check calls to a `WorkerEntrypoint` through `exports`.

Tenet also follows wrappers, factories and callbacks using [type information](/tenet/type-checking/). When a client maps a stub to a type of its own, Tenet looks up where the called method is declared:

```ts
type Client<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Task<Awaited<R>>
    : never;
};
declare function connect<T extends Rpc.DurableObjectBranded>(
  namespace: () => DurableObjectNamespace<T>
): Task<Client<DurableObjectStub<T>>>;

connect(() => exports.Cart).andThen((cart) => cart.add('book'));
```

A cast such as `env.CATALOG as unknown as CatalogRpc`, or a binding typed `Fetcher & CatalogRpc`, connects calls on `CatalogRpc` to that binding. `Pick<Cart, 'add'>` could be a stub or the object itself, so Tenet treats the receiver as unresolved.

Keep declarations such as `worker-configuration.d.ts` available for both revisions, including generated files that aren't in Git. Without them, these receivers become `any`. A dynamic call like `cart[method](item)` is not checked. An opaque wrapper or an external caller can escape detection entirely.

## Read the report

Use `--format json` to see the evidence. In a [workspace](/tenet/workspaces/):

- **Backward:** `packages[].breaking_changes` lists API changes. `service_binding_impacts` connects them to base bindings, including Durable Objects. A binding can appear without detected calls. Use `npx tenet check origin/main --callsites-only` to keep only backward changes with detected base calls.
- **Forward:** `forwards_compat_impacts` compares head calls with base implementations. A method added to both the caller's expectations and the service in the same change can still fail during rollout. The same goes for a new entrypoint class in a Worker that's already deployed. A wholly new service package has no deployed version to compare, and a new Durable Object class in the caller's own Worker has no deployed objects.

For a service without an explicit entrypoint, Tenet looks for a single `WorkerEntrypoint` or a recognizable default export in the Wrangler entry file. If it can't resolve a required binding target, the check can fail. Verify the Worker name, environment and target class.

Check `affected_call_sites` for the file, line, column, enclosing function and `stub_source`. If several bindings share an interface and Tenet can't distinguish them, `ambiguous_bindings` lists the candidates. Verify the target before treating a candidate as a definite call.

For each forward impact, read `breaking_change.type`:

| Evidence                                                         | Interpretation                                                                                              |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `MethodNotInBase`                                                | The deployed class doesn't expose the method. Deploy it before using it.                                    |
| `ClassNotInBase`                                                 | The deployed Worker doesn't export the class. Deploy the Worker that adds it before calling it.             |
| `SignatureMismatch` with `affected_call_sites[].incompatibility` | Tenet found a specific problem at that site, such as a rejected literal argument or a missing result field. |
| `SignatureMismatch` without a site reason                        | Review `breaking_change.changes` as a potential mismatch, not a proven failure at that site.                |

Check each site separately. For forward changes, `old_type` is what head expects and `new_type` is what base supplies. If the deployed method returns `Promise<void>`, reading `(await cart.add('book')).total` can confirm a mismatch. Passing the whole result elsewhere can leave the risk uncertain. Discarding the result avoids a return-only finding, not a missing method or incompatible argument.

## Incomplete call-site coverage

Suppose a deployed gateway calls `env.CATALOG.lookup()` directly but calls `reserve()` through a factory whose declarations are missing. If head removes both methods, `--callsites-only` can report the confirmed `lookup` removal and still **exit 2** because it can't identify the receiver of `reserve`.

Look for this shape in the workspace report:

```json
{
  "coverage": {
    "forward": "callsites",
    "skipped_packages": {},
    "incomplete": true,
    "unresolved_callers": [
      {
        "revision": "base",
        "caller": "gateway",
        "method": "reserve",
        "location": "src/index.ts:11:33"
      }
    ]
  }
}
```

Each unresolved location identifies the revision (`base` or `head`), caller package, method and package-relative file with one-based line and column. Tenet doesn't count it as an affected site, even when another call to that method is confirmed. Restore the missing types and rerun. Complete reports omit `incomplete` and `unresolved_callers`; always check the [exit status](/tenet/comparisons/).
