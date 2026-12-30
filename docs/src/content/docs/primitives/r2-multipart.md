---
title: Resumable R2 uploads
description: Add a typed resumable-upload capability to an existing private R2 binding.
---

Use the R2 upload binding transform when a file is too large for one request or an upload needs to resume after a disconnect. The application keeps its existing bucket. The transform adds `bucket.uploads` and supplies the durable coordinator behind it; ordinary R2 methods keep their signatures and behavior.

## Enable the binding transform

Keep the bucket in your source Wrangler config:

```jsonc
{
  "name": "upload-example",
  "main": "worker.ts",
  "compatibility_date": "2026-07-07",
  "r2_buckets": [{ "binding": "ARTIFACTS", "bucket_name": "artifact-staging" }],
}
```

Enable uploads on all R2 bindings in the entry Worker with one Vite plugin:

```ts
import { defineConfig } from 'vite';
import { doTransforms } from '@durability/transforms/vite';
import { r2Uploads } from 'durability/r2/upload/vite';

export default defineConfig({
  plugins: [await doTransforms({ bindings: [r2Uploads] })],
});
```

This mode includes Cloudflare's Vite plugin; do not also add `cloudflare()`. It requires Vite 8, `@cloudflare/vite-plugin` 1.72.1 or later, and Wrangler 4.171.0 or later as development dependencies. Existing `doTransforms()` usage without `bindings` remains a source-transform plugin. Configure an alternate Wrangler path with `wrangler`, or pass Cloudflare options such as `persistState` under `cloudflare`.

The plugin finds every R2 binding in the selected Cloudflare environment of the entry Worker, including buckets you add later. It does not extend auxiliary Workers. To opt in only `ARTIFACTS`, use `bindings: { ARTIFACTS: r2Uploads }` instead.

The plugin generates the coordinator exports and deployment configuration, and writes `do-transforms.generated.d.ts` beside your main module. Include this file in your TypeScript project. Source Wrangler settings and bucket names are preserved; the plugin neither provisions resources nor changes bucket public-access settings.

## Use the bucket

Inside an authenticated Worker handler, or code using the imported Workers `env`:

```ts
const upload = env.ARTIFACTS.uploads.get(uploadId);
await upload.setup({
  key: `staging/${uploadId}`,
  size: file.size,
  customMetadata: { sourceUploadId: uploadId },
});

await env.ARTIFACTS.put('ordinary.txt', 'Normal R2 methods still work');
const object = await env.ARTIFACTS.get('ordinary.txt');
```

Binding reads are transformed using the existing `doTransforms` scope rules: Worker handler environments, trusted `this.env`, imported Workers environments, and their supported aliases. Pass the enhanced bucket to ordinary helpers rather than passing an unwrapped environment and expecting arbitrary parameter names to be recognized. The [upload recipe](https://github.com/avenceslau/durability/tree/main/examples/r2-multipart) uses `this.env.ARTIFACTS` in a private `WorkerEntrypoint`.

Each configured bucket binding gets a separate coordinator class, so the same upload ID on two bindings does not share state. Upload IDs and staging keys must be chosen by the application and tied to the authenticated owner. Different writers, including aliases of the same physical bucket, must not write the same staging key. Authorization, quotas, artifact verification, and publication remain application responsibilities. Neither the transform nor its coordinator creates a public HTTP endpoint or presigned URL. Install it in your private artifact Worker if only that service should have the R2 binding.

## Worker-to-Worker RPC

`uploads.get()` returns a native Durable Object stub, not a transport descriptor. A private `WorkerEntrypoint` can bind the key and size before returning that RPC capability:

```ts
async openUpload(uploadId: string, fileSize: number) {
  const upload = this.env.ARTIFACTS.uploads.get(uploadId);
  await upload.setup({ key: `staging/${uploadId}`, size: fileSize });
  return upload;
}
```

This method belongs on a trusted application service; authorize the upload ID's owner before granting the capability. The receiving Worker calls the target directly:

```ts
const upload = await env.ARTIFACT_SERVICE.openUpload(uploadId, fileSize);
const state = await upload.status();
await upload.uploadPart(partNumber, partBody);
const receipt = await upload.complete();
```

`partBody` is a stream for the corresponding missing byte range. Send all missing parts before completing. No helper, HTTP serialization, or transport adapter is needed for these Worker calls. Returning the stub grants the full upload interface, including abort; an application can return a narrower `RpcTarget` if needed. The supplied example's public HTTP handler returns 404 and requires a private service binding for RPC.

## Browser client

`durability/r2/upload/client` has no runtime dependencies or Workers imports. It handles file slicing, resume, concurrency, retries, and progress for a browser `File` or `Blob`. Supply an application transport connected to authenticated endpoints:

```ts
import { uploadFile, type UploadTransport } from 'durability/r2/upload/client';

declare const transport: UploadTransport;

const receipt = await uploadFile(file, transport, {
  concurrency: 2,
  signal: controller.signal,
  onProgress: ({ uploadedBytes, totalBytes }) => {
    console.log(`${uploadedBytes}/${totalBytes} bytes acknowledged`);
  },
});
```

`transport`, `file`, and `controller` above belong to your application; the declaration only shows the required type, not an included HTTP implementation. The transport supplies `setup(size, signal)`, `uploadPart(number, stream, signal)`, and `complete(signal)`, bound to one authorized upload. Forward the supplied `AbortSignal` to `fetch` and validate response JSON at the HTTP boundary. Browser clients never receive bucket credentials, a direct bucket URL, or an R2 multipart-upload ID.

The client first calls `setup(size)` to resume, sends only missing ranges, and calls `complete()` even when no parts are missing. It defaults to the server's advertised `maxConcurrentParts`, or uses `min(concurrency, maxConcurrentParts)` when a positive integer is supplied. The server independently admits three active parts per upload across all callers. There is no global limit across uploads.

Each transport call gets at most three attempts with 250 ms and 500 ms delays. Each part retry gets a fresh stream over the same file slice. All transport rejections are retried within that bound; an exhausted part failure stops the client without completing. Progress counts acknowledged bytes, including resumed parts, not bytes merely sent. A full progress bar is not a completion receipt: await the returned promise.

Cancelling the client stops new work and retries but does not call server `abort()`. Resume by calling `uploadFile` again with the same upload and original bytes. An admitted RPC may still settle, and a transport that ignores cancellation must settle before the client finishes stopping. The client cannot detect a different same-sized file in already acknowledged ranges; ensure source identity or allocate a new upload ID.

## Upload handle and limits

- **`setup({ key, size, customMetadata })`** creates one upload per object, or returns the state of an identical prior setup. Optional `customMetadata` is a string-to-string record passed to R2. Supply the same entries on every retry, in any order. Use nonempty keys. The coordinator reserves `durability-upload` (case-insensitive) for recovery and rejects `__proto__`, `prototype`, and `constructor` instead of silently omitting those fields. Include the marker in your metadata size budget. Changed inputs are rejected. `status()` reads persisted state and returns `null` before setup. An empty `missingParts` list alone does not mean completion.
- **`uploadPart(number, stream)`** validates the actual length and records a SHA-256 part fingerprint before R2 writes. Identical retries return the stored ETag while uploading; different bytes are rejected. Busy calls must retry with a fresh stream. The object buffers at most one 5 MiB payload per admitted part, with a 60-second body-read timeout.
- **`complete()`** waits for admitted parts and commits acknowledged ETags in part order. Retries reconcile an uncertain R2 completion and return a stable `{ key, size, etag, version }` receipt. Compare `version` with the [R2 object's version](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#r2object-definition) to detect a later overwrite, even with identical bytes. Receipts already committed before version tracking omit `version`. If you require exact identity, reject those receipts. The ETag is not a full-file integrity digest.
- **`abort()`** discards an incomplete upload, never a completed R2 object. The cleanup alarm does the same after 24 hours from initial setup. Terminal receipts remain; per-part rows are removed. A new attempt requires a new upload ID and staging key.

With 5 MiB parts and R2's 10,000-part limit, the maximum size is 52,428,800,000 bytes (about 48.8 GiB). The final part may be smaller. No layer buffers the whole file.

## Deployment and recovery

Deploy the configuration emitted by `vite build`, not the source config that lacks generated coordinators. For this Worker's default Vite environment, it is `dist/upload_example/wrangler.json`. Wrangler's SQLite class declarations are separate from the application SQL schema, which the coordinator manages through Durability migrations.

Each R2 binding gets a class named `DurabilityBinding_<binding name>`, such as `DurabilityBinding_ARTIFACTS`. New Workers use declarative SQLite exports. With an existing legacy migration history, explicitly list each new class once in a `new_sqlite_classes` migration; the plugin preserves the history and never invents or reorders tags. Treat changes to binding names, Worker names, coordinator implementations, or the physical bucket behind a binding as state migrations, not cosmetic edits. Drain or deliberately migrate active uploads before changing that bucket. Automatic adoption through coordinator renames or transfers is unsupported. Reserved export collisions and unsafe class lifecycle changes fail closed.

- **Create:** a crash after R2 creation but before the upload ID is persisted can leave an orphan. Keep an R2 lifecycle rule that aborts incomplete multipart uploads; the DO can only abort IDs it knows.
- **Part:** a crash after R2 writes but before SQLite records the ETag requires the caller to resend identical bytes. Streams are not durably replayed. A stale write after eviction can invalidate an ETag; if completion cannot reconcile, abort and start a fresh upload.
- **Complete:** reconciliation checks the staging object's private upload marker and exact size. Recovery records the version observed by `head()`. Do not overwrite or delete the staging key before the receipt is durable. A replacement that copies the marker and size during this window cannot be distinguished from the original. There is no exactly-once transaction across SQLite and R2.

For the extension mechanism rather than a specific uploader, see [Build your own binding transform](https://github.com/avenceslau/durability/tree/main/examples/binding-transform).
