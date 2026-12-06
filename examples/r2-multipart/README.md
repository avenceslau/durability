# R2 uploads with Vite

`vite.config.ts` adds the upload Durable Object and private bucket binding with:

```ts
r2Upload({ binding: 'UPLOADS', bucket: 'artifact-staging' });
```

The plugin includes Cloudflare's Vite integration. The source `wrangler.jsonc` keeps application settings only; Vite emits a complete deployment configuration. `worker.ts` demonstrates the typed upload client over native RPC and returns 404 for public requests. It is not an authenticated upload HTTP API.

From the repository root, build this workspace example with:

```sh
pnpm --filter durability-examples exec vite build r2-multipart \
  --config r2-multipart/vite.config.ts --configLoader runner
```

The runner is needed here because workspace exports point at TypeScript source. Consumers of the published package use ordinary `vite build`. The generated config is `examples/r2-multipart/dist/durability_r2_multipart_example/wrangler.json`.

Generate binding types or deploy from that generated config, not the source config. Provision the private `artifact-staging` bucket separately. Do not enable public R2 URLs. The plugin does not create resources, grant access, or supply application authentication. If the bucket must be isolated from a public registry Worker, install this plugin in the private artifact Worker, not the public entry Worker.

See the [upload guide](https://durability.shirei.dev/primitives/r2-multipart/) for peer versions, legacy migration handling, transport types, resume semantics, and failure windows.
