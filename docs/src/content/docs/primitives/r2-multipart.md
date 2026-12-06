---
title: Resumable R2 multipart uploads
description: Resume uploads into a private R2 bucket through Durable Object RPC.
---

Use `DurabilityR2MultipartUpload` from `durability/r2-multipart` to stage a non-empty artifact in private R2. The Durable Object holds the upload ID and part acknowledgements; clients can reconnect and send only the missing parts. A completed upload is a staged object, **not publication** or verification of the full artifact.

## One-line Vite integration

Install Vite 8, `@cloudflare/vite-plugin` 1.72.1 or later, and Wrangler 4.171.0 or later as development dependencies. Keep your application's Worker name, `main`, compatibility date, and other settings in its existing `wrangler.jsonc`.

```ts
import { defineConfig } from 'vite';
import { r2Upload } from 'durability/r2/upload/vite';

export default defineConfig({
  plugins: [r2Upload({ binding: 'UPLOADS', bucket: 'artifact-staging' })],
});
```

This includes Cloudflare's Vite plugin: do **not** add a second `cloudflare()` call. An optional second argument accepts Cloudflare plugin options other than `config`, such as `{ configPath: './wrangler.jsonc', persistState: false }`. The plugin applies to the entry Worker, not auxiliary Workers. It reads the already-selected Cloudflare environment; select an environment-specific bucket in your Vite config when necessary.

The plugin generates an entry module under `node_modules/.cache/durability/r2-upload/` that preserves your default Worker and explicit named exports, and adds `MultipartUpload`. It adds the `UPLOADS` namespace, private `UPLOAD_BUCKET` binding, and a declarative SQLite class export to the derived configuration. Durability still owns the object's SQL schema migrations. Your Worker source and source Wrangler file are not rewritten. Remove a manual `MultipartUpload` export when enabling the plugin; name conflicts, wildcard application re-exports, and destructured exported variables fail the build instead of silently shadowing application exports.

Cloudflare emits the deployable configuration during `vite build`. Deploy and generate binding types from that output, not the unmodified source config. For a Worker named `upload-example`:

```sh
vite build
wrangler types --config dist/upload_example/wrangler.json
wrangler deploy --config dist/upload_example/wrangler.json
```

Use the output path printed by your build; it follows Cloudflare's Vite environment name. `wrangler types` against the source file cannot see programmatic bindings. The plugin does not create buckets, disable pre-existing R2 public access, or add authentication. Provision the private bucket separately, and keep public bucket access disabled.

**Existing legacy migrations:** declarative Durable Object exports and the legacy `migrations` array cannot be mixed. If your application uses legacy migrations, explicitly append a `new_sqlite_classes: ['MultipartUpload']` migration to the source config once. The plugin reuses that declaration and preserves the entire migration history; it refuses to invent or reorder tags. Renamed, transferred, deleted, or legacy-KV upload classes require a deliberate application migration, not an automatic conversion.

See the [Vite example](https://github.com/avenceslau/durability/tree/main/examples/r2-multipart), which needs no manual upload bindings or export.

## Manual binding without Vite

Export the class from the Worker entrypoint:

```ts
export { DurabilityR2MultipartUpload as MultipartUpload } from 'durability/r2-multipart';
```

In Wrangler, add a namespace and a `new_sqlite_classes` migration for `MultipartUpload`, and bind the private bucket as `UPLOAD_BUCKET`. The object owns its physical alarm and applies its SQLite schema through Durability migrations. Do not enable the Vite plugin alongside this manual export.

Allocate a stable, server-generated upload ID and a unique R2 staging key per attempt. Keep the ID, key, and source bytes the same on retries. Do not share the key with other writers or overwrite, delete, or copy over the staged object while the upload may still be reconciling. Your Worker authenticates and authorizes each request, maps the upload ID to its owner and staging key, and enforces quotas. Do not let browser clients select arbitrary R2 keys.

## Upload and resume with the typed client

`durability/r2-multipart/client` is browser-safe and has no runtime dependencies or Workers imports. `uploadR2Multipart` takes a `Blob` (including a browser `File`) and a transport bound to one authorized upload. The transport shares the server's request and response types, but does not choose authentication or an HTTP protocol for your application.

For native Worker RPC, use the same client with this adapter:

```ts
import {
  uploadR2Multipart,
  type R2MultipartTransport,
} from 'durability/r2-multipart/client';

const upload = env.UPLOADS.getByName(uploadId);
const transport = {
  setup: (size) => upload.setup({ key: `staging/${uploadId}`, size }),
  uploadPart: (number, body) => upload.uploadPart(number, body),
  complete: () => upload.complete(),
} satisfies R2MultipartTransport;

const staged = await uploadR2Multipart(file, transport, {
  signal: controller.signal,
  concurrency: 2,
  onProgress: ({ uploadedBytes, totalBytes }) => {
    console.log(`${uploadedBytes}/${totalBytes} bytes acknowledged`);
  },
});
// staged is { key, size, etag }; this resolves only after complete succeeds.
```

In this fragment `file`, `controller`, `env`, and `uploadId` belong to your application. In a browser, implement the same `R2MultipartTransport` against authenticated endpoints instead of native DO RPC. Each transport method receives an `AbortSignal`; forward it to `fetch`. Validate JSON responses at that HTTP boundary rather than asserting them to the shared types. The server must choose the key and bind the upload ID to the caller; never forward a browser-selected R2 key.

The client first calls `setup(size)` to resume, then sends only missing ranges. The upload state advertises `maxConcurrentParts`; the client defaults to that limit or uses `min(concurrency, maxConcurrentParts)` when a positive integer `concurrency` is supplied. Invalid client or server limits are rejected before sending parts. The Durable Object independently enforces its three-part limit across all callers of the same upload, not three per client; competing clients can still receive busy errors. There is no global limit across uploads. The client explicitly calls `complete()` even when no parts are missing. Each transport call gets at most three attempts, with 250 ms and 500 ms delays. Each part retry gets a fresh stream over the same file slice. All transport rejections are retried within that bound, including permanent errors; after exhaustion the client rejects and does not complete.

Progress counts acknowledged bytes, including previously uploaded parts, not bytes merely sent over the network. A progress value equal to the file size is not proof of completion; await the returned promise. Cancelling via `signal` stops new work and retries, but does not call server `abort()`: call the client again with the same upload and original bytes to resume. An already admitted RPC may still settle, and adapters that ignore the signal must settle before the client can finish cancellation. Call server `abort()` explicitly when you intend to discard the upload.

The client checks the returned file size, part ranges, and completion receipt. It cannot detect that a newly selected file has different bytes in an already acknowledged range. Reuse the same source on resume, or allocate a new upload ID.

For a browser upload, do the slicing in the browser and send each slice to your authenticated Worker API. The Worker passes the raw `request.body` to `upload.uploadPart(partNumber, request.body)` after checking the body is present. Neither layer needs to buffer the whole file. No public R2 URL, presigned upload, or client-visible R2 upload ID is needed.

- **`setup({ key, size })`** returns the existing state for identical inputs, even after completion or abort. Different inputs for the same object are rejected. `status()` reads the SQLite snapshot without contacting R2; it returns `null` before setup. `missingParts` contains one-based part numbers and half-open byte ranges while `uploading`. An empty list alone never proves completion.
- **`uploadPart(number, stream)`** reads and checks the exact byte count before writing to R2. The object buffers at most one 5 MiB payload per admitted part, with at most three active parts. Reads have a 60-second timeout. Overlapping calls for the same part and calls over the concurrency limit are rejected as busy; retry with backoff and a fresh stream. Identical acknowledged retries return the stored ETag while uploading; different bytes for the same part are rejected, including after an unacknowledged R2 write. A timeout or eviction does not cause the object to replay the body. The caller must resend the same bytes.
- **`complete()`** waits for admitted parts, rejects missing parts, then sends their ETags to R2 in ascending part order. Retry after an uncertain response. Once recorded, repeated calls return the same receipt, not a live check that the object still exists. Do not use the multipart ETag as a full-file checksum.
- **`abort()`** stops an incomplete upload and returns the terminal status (`null` if not set up). The cleanup alarm does the same after 24 hours from initial setup; retries and status checks do not extend the deadline. Retry a failed manual abort; Cloudflare retries failed alarm deliveries. Neither path deletes a completed R2 object. Terminal rows remain as small receipts; per-part rows are removed. A new attempt needs a new object ID and staging key.

R2 allows up to 10,000 parts, with at least 5 MiB per non-final part. This primitive uses equal 5 MiB parts except for the last, which may be smaller. The resulting limit is **52,428,800,000 bytes** (about 48.8 GiB), intentionally below the bucket's full multipart capacity.

## Crash boundaries

- **Create:** If R2 creates an upload but the ID is lost before SQLite records it, `setup()` retries creation. The first upload cannot be found through the native binding. Keep an R2 lifecycle rule that aborts incomplete multipart uploads (R2 defaults to seven days) to clean up these orphans. The Durable Object alarm can only abort IDs it knows.
- **Part:** The object records the part's SHA-256 fingerprint before sending it to R2, then records the ETag after R2 acknowledges it. A retry in that gap can write the same part again. If a stale write after eviction invalidates an ETag and R2 rejects completion, the primitive does not infer a successful commit; abort or let the upload expire and start a fresh attempt.
- **Complete:** If R2 committed but SQLite did not, completion checks the staging key for this upload's private metadata marker and exact size. A matching object repairs the local receipt; a different object is not proof of success. Keep the staging key untouched until the receipt is durable. If the matching object has been removed or replaced before reconciliation, the primitive cannot prove that the earlier commit succeeded. There is no exactly-once transaction across SQLite and R2.

The typed client and server stage bytes only. They do not verify a full-artifact digest or implement registry release policy. Browser cancellation does not abort server storage, and an empty missing-part list does not prove publication or even R2 completion.
