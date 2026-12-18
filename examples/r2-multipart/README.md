# Resumable uploads on an R2 binding

Keep your private buckets in `wrangler.jsonc`. Enable uploads on every R2 binding in the entry Worker:

```ts
import { doTransforms } from '@durability/transforms/vite';
import { r2Uploads } from 'durability/r2/upload/vite';

export default {
  plugins: [await doTransforms({ bindings: [r2Uploads] })],
};
```

To enable uploads only on `ARTIFACTS`, use `bindings: { ARTIFACTS: r2Uploads }` instead.

Inside an authorized Worker handler, `env.ARTIFACTS.uploads.get(uploadId)` returns the durable upload handle. Normal R2 methods still work. The plugin generates an independent coordinator for this bucket; no uploader namespace or class export needs manual wiring.

`worker.ts` is a private `WorkerEntrypoint`. Its `openUpload(uploadId, fileSize)` method initializes the upload and returns the native Durable Object stub as an RPC capability. Trusted callers must authorize the upload ID's owner before requesting it. Key and size are bound before the capability leaves the service; conflicting setup calls cannot replace them. The HTTP handler always returns 404.

Bind this Worker as a service named `ARTIFACT_SERVICE` in a trusted caller. No client helper or transport adapter is needed inside that Worker:

```ts
const upload = await env.ARTIFACT_SERVICE.openUpload(uploadId, fileSize);
const state = await upload.status();
await upload.uploadPart(partNumber, partBody);
const receipt = await upload.complete();
```

Here `partNumber` and `partBody` describe one requested range from `state.missingParts`; send all missing ranges before completing. Retrying uses the same upload ID and original bytes. The returned capability grants the full upload interface, including abort, so only pass it to a caller allowed to control that upload. Use a narrower `RpcTarget` if an application needs to restrict those methods further.

The browser-safe `uploadFile` client remains useful for slicing a `File`, limiting concurrency, retries, and progress. Browser transports connect to authenticated application endpoints; browsers do not receive the R2 binding. This recipe does not implement that HTTP API.

From the repository root:

```sh
pnpm --filter durability-examples exec vite build r2-multipart \
  --config r2-multipart/vite.config.ts --configLoader runner
```

The runner is needed because workspace exports point at TypeScript source. The config awaits the plugin so optional Cloudflare tooling loads during config evaluation. Published packages use ordinary `vite build`. The generated deployment config is `examples/r2-multipart/dist/durability_r2_multipart_example/wrangler.json`. The plugin also writes `do-transforms.generated.d.ts` for application binding types.

This mode already includes Cloudflare's Vite plugin. Keep the bucket private and provision it separately. Install the transform in the private artifact Worker if only that service should have R2 access. Upload completion stages bytes; it does not verify or publish an artifact.

See the [upload guide](https://durability.shirei.dev/primitives/r2-multipart/) for peer versions, migration handling, transport types and recovery, or [Build your own binding transform](../binding-transform) for the extension mechanism.
