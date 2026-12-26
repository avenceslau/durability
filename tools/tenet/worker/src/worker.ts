import { DurableObject } from 'cloudflare:workers';
import { LocalDOFilesystem } from 'durable-object-fs';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mount, withMounts } from 'worker-fs-mount';
import tenet from './tenet_worker.wasm';

const maxBodyBytes = 16 * 1024;
const limitBody = bodyLimit({ maxSize: maxBodyBytes });

type TenetExports = {
  memory: WebAssembly.Memory;
  input(length: number): number;
  check(): number;
  output(): number;
};

function compare(bytes: Uint8Array): Response {
  if (bytes.length > maxBodyBytes) {
    return Response.json({ error: 'Comparison too large' }, { status: 413 });
  }

  // SAFETY: lib.rs defines this ABI; only the build's CompiledWasm module is instantiated.
  const wasm = new WebAssembly.Instance(tenet).exports as TenetExports;
  const address = wasm.input(bytes.length);
  new Uint8Array(wasm.memory.buffer, address, bytes.length).set(bytes);

  try {
    const length = wasm.check();

    const reportBytes = new Uint8Array(
      wasm.memory.buffer,
      wasm.output(),
      Math.abs(length)
    );

    return new Response(reportBytes, {
      status: length > 0 ? 200 : 422,
      headers: {
        'Content-Type': 'application/json',
        'X-Wasm-Memory-Bytes': String(wasm.memory.buffer.byteLength),
      },
    });
  } catch {
    return Response.json({ error: 'Incomplete comparison' }, { status: 422 });
  }
}

const app = new Hono();

app.post('/compare', limitBody, async (context) => {
  return compare(new Uint8Array(await context.req.arrayBuffer()));
});

export default app;

const paths = [
  '/base/index.ts',
  '/base/types.ts',
  '/head/index.ts',
  '/head/types.ts',
] as const;

const files = new Hono();

for (const path of paths) {
  files.put(path, limitBody, async (context) => {
    const bytes = await context.req.arrayBuffer();

    const decoder = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    });

    let source: string;

    try {
      source = decoder.decode(bytes);
    } catch {
      return context.json({ error: 'Invalid UTF-8' }, 422);
    }

    const file = `/workspace${path}`;

    if (existsSync(file)) {
      return context.text('File already supplied', 409);
    }

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);

    return context.body(null, 204);
  });
}

files.get('/compare', (context) => {
  if (!paths.every((path) => existsSync(`/workspace${path}`))) {
    return context.json({ error: 'Missing file' }, 422);
  }

  const revision = (side: 'base' | 'head') => ({
    'index.ts': readFileSync(`/workspace/${side}/index.ts`, 'utf8'),
    'types.ts': readFileSync(`/workspace/${side}/types.ts`, 'utf8'),
  });

  const body = JSON.stringify({
    base: revision('base'),
    head: revision('head'),
  });

  return compare(new TextEncoder().encode(body));
});

export class Workspace extends DurableObject {
  override fetch(request: Request) {
    return withMounts(() => {
      mount('/workspace', new LocalDOFilesystem(this.ctx.storage));

      return files.fetch(request);
    });
  }
}
