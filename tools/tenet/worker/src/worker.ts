import { DurableObject } from 'cloudflare:workers';
import { LocalDOFilesystem } from 'durable-object-fs';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mount, withMounts } from 'worker-fs-mount';
import tenet from './tenet_worker.wasm';

const httpStatus = {
  ok: 200,
  noContent: 204,
  conflict: 409,
  payloadTooLarge: 413,
  unprocessableContent: 422,
} as const;

const maxBodyBytes = 128 * 1024;
const limitBody = bodyLimit({
  maxSize: maxBodyBytes,
  onError: (context) =>
    context.json({ error: 'Comparison too large' }, httpStatus.payloadTooLarge),
});

type TenetExports = {
  memory: WebAssembly.Memory;
  input(length: number): number;
  check(): number;
  output(): number;
};

export type Revision = {
  entrypoints: readonly string[];
  files: readonly (readonly [path: string, source: string])[];
};

export function compare(bytes: Uint8Array): Response {
  if (bytes.length > maxBodyBytes) {
    return Response.json(
      { error: 'Comparison too large' },
      { status: httpStatus.payloadTooLarge }
    );
  }

  try {
    // SAFETY: lib.rs defines this ABI; only the build's CompiledWasm module is instantiated.
    const wasm = new WebAssembly.Instance(tenet).exports as TenetExports;
    const address = wasm.input(bytes.length);
    new Uint8Array(wasm.memory.buffer, address, bytes.length).set(bytes);
    const length = wasm.check();
    const reportBytes = new Uint8Array(
      wasm.memory.buffer,
      wasm.output(),
      Math.abs(length)
    );

    return new Response(reportBytes, {
      status: length > 0 ? httpStatus.ok : httpStatus.unprocessableContent,
      headers: {
        'Content-Type': 'application/json',
        'X-Wasm-Memory-Bytes': String(wasm.memory.buffer.byteLength),
      },
    });
  } catch {
    return Response.json(
      { error: 'Incomplete comparison: Wasm failure' },
      { status: httpStatus.unprocessableContent }
    );
  }
}

const app = new Hono();

app.post('/compare', limitBody, async (context) => {
  return compare(new Uint8Array(await context.req.arrayBuffer()));
});

export default app;

// A single immutable upload keeps the two revisions atomic. Repository paths never become mount paths.
const project = '/workspace/comparison.json';
const files = new Hono();

files.put('/compare', limitBody, async (context) => {
  const bytes = new Uint8Array(await context.req.arrayBuffer());
  if (existsSync(project)) {
    return context.json(
      { error: 'Project already supplied' },
      httpStatus.conflict
    );
  }

  const response = compare(bytes);
  if (!response.ok) {
    return response;
  }

  writeFileSync(project, bytes);
  return context.body(null, httpStatus.noContent);
});

files.get('/compare', (context) => {
  if (!existsSync(project)) {
    return context.json(
      { error: 'Missing project' },
      httpStatus.unprocessableContent
    );
  }

  return compare(readFileSync(project));
});

export class Workspace extends DurableObject {
  override fetch(request: Request) {
    return withMounts(() => {
      mount('/workspace', new LocalDOFilesystem(this.ctx.storage));

      return files.fetch(request);
    });
  }
}
