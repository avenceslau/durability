import tenet from '../target/wasm32-unknown-unknown/release/tenet_worker.wasm';

export const httpStatus = {
  ok: 200,
  noContent: 204,
  badRequest: 400,
  conflict: 409,
  payloadTooLarge: 413,
  unprocessableContent: 422,
  internalServerError: 500,
} as const;

export const maxBodyBytes = 128 * 1024;

type TenetExports = {
  memory: WebAssembly.Memory;
  input(length: number): number;
  check(): number;
  inspect(): number;
  output(): number;
};

export type Revision = {
  entrypoints: readonly string[];
  files: readonly (readonly [path: string, source: string])[];
  resolutions?: readonly (readonly [
    importer: string,
    specifier: string,
    target: string,
  ])[];
};

export function compare(
  bytes: Uint8Array,
  operation: 'check' | 'inspect' = 'check'
): Response {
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
    const length = wasm[operation]();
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
