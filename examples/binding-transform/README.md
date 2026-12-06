# Build your own binding transform

A binding transform extends an existing resource instead of exposing another resource for callers to wire manually. This example adds `env.FILES.text(key)` to an R2 bucket. The R2 upload transform uses the same mechanism, with a durable coordinator behind its `uploads` capability.

## 1. Implement a synchronous factory

`with-text.ts` receives the original native binding. `extendBinding` adds methods without copying away native methods or changing their receiver, and rejects member collisions:

```ts
import { extendBinding } from '@durability/transforms';

export function withText(bucket: R2Bucket) {
  return extendBinding(bucket, {
    async text(key: string): Promise<string | null> {
      const object = await bucket.get(key);
      return object ? object.text() : null;
    },
  });
}
```

Keep the factory synchronous. Perform I/O in its methods, not during binding construction. `env.FILES.get()` and `put()` retain their original behavior. The caller-transform layer still provides `.with(timeout, ...)` for async methods on the augmented binding.

## 2. Register its build-time description

```ts
import {
  doTransforms,
  type BindingTransform,
} from '@durability/transforms/vite';

const text = {
  bindingType: 'r2_bucket',
  module: './with-text.ts',
  factory: 'withText',
} satisfies BindingTransform;

export default {
  plugins: [await doTransforms({ bindings: { FILES: text } })],
};
```

`module` is a package specifier or a path relative to the Wrangler configuration. `factory` is its named runtime export. `bindingType` must match the existing Wrangler binding: this transform does not create an R2 bucket or change its identity. The plugin infers the augmented binding type from the factory's return type. Include `do-transforms.generated.d.ts` in the application's TypeScript project.

This mode includes Cloudflare's Vite plugin. Keep the existing `FILES` R2 binding in `wrangler.jsonc`; do not add another `cloudflare()` plugin. Use the generated deployment configuration after building.

## 3. Use it in authorized Worker code

```ts
const contents = await env.FILES.text('notes.txt'); // string | null
await env.FILES.put('notes.txt', 'Updated notes'); // ordinary R2 API
```

Use binding reads inside a Worker handler, trusted `this.env`, or the imported Workers `env`. Pass the enhanced binding into helpers instead of relying on arbitrary environment parameter names. The example's public handler returns 404 deliberately: the extension supplies no authentication or public storage endpoint.

## When a capability needs durable state

A description can additionally declare a coordinator:

```ts
const uploads = {
  bindingType: 'r2_bucket',
  module: 'durability/r2/upload',
  factory: 'withUploads',
  coordinator: {
    module: 'durability/r2/upload',
    export: 'R2Upload',
    binding: 'UPLOAD_BUCKET',
  },
} satisfies BindingTransform;
```

The runtime factory receives `(originalBinding, coordinatorNamespace)`. The plugin generates an independent subclass named `DurabilityBinding_<binding name>` per configured resource. Its constructor supplies the original resource under the coordinator's declared binding name. This is constructor wiring, not isolation from other code or global bindings in the same Worker. The upload factory exposes `uploads.get(id)` over that namespace. Keep authorization at the application boundary and use Durability migrations for coordinator-owned SQL tables.

New Workers get declarative SQLite exports. Applications using legacy migrations must explicitly declare each coordinator once. Binding and Worker names determine persisted identity: renames need deliberate migration. A missing resource, wrong resource type, reserved application export, or incompatible class lifecycle declaration fails rather than silently attaching unrelated state.

## Validate this workspace example

```sh
pnpm --filter durability-examples exec vite build binding-transform \
  --config binding-transform/vite.config.ts --configLoader runner
```

The runner is needed because workspace package exports point at TypeScript source. Await the plugin during config evaluation so its optional Cloudflare tooling is ready before the config runner closes. Published packages use ordinary `vite build`. The bucket remains private and must be provisioned separately.
