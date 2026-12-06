# Resumable uploads on an R2 binding

Keep the private `ARTIFACTS` bucket binding in `wrangler.jsonc`, then enable its upload capability:

```ts
import { doTransforms } from '@durability/transforms/vite';
import { r2Uploads } from 'durability/r2/upload/vite';

export default {
  plugins: [await doTransforms({ bindings: { ARTIFACTS: r2Uploads } })],
};
```

Inside an authorized Worker handler, `env.ARTIFACTS.uploads.get(uploadId)` returns the durable upload handle. Normal R2 methods still work. The plugin generates an independent coordinator for this bucket; no uploader namespace or class export needs manual wiring.

`worker.ts` demonstrates the typed client over native RPC. Pass `env.ARTIFACTS` from an authorized Worker handler into `uploadToStaging`, together with a server-owned upload ID and unchanged source bytes. Its default HTTP handler returns 404; this recipe does not expose a public upload API or grant read access.

From the repository root:

```sh
pnpm --filter durability-examples exec vite build r2-multipart \
  --config r2-multipart/vite.config.ts --configLoader runner
```

The runner is needed because workspace exports point at TypeScript source. The config awaits the plugin so optional Cloudflare tooling loads during config evaluation. Published packages use ordinary `vite build`. The generated deployment config is `examples/r2-multipart/dist/durability_r2_multipart_example/wrangler.json`. The plugin also writes `do-transforms.generated.d.ts` for application binding types.

This mode already includes Cloudflare's Vite plugin. Keep the bucket private and provision it separately. Install the transform in the private artifact Worker if only that service should have R2 access. Upload completion stages bytes; it does not verify or publish an artifact.

See the [upload guide](https://durability.shirei.dev/primitives/r2-multipart/) for peer versions, migration handling, transport types and recovery, or [Build your own binding transform](../binding-transform) for the extension mechanism.
