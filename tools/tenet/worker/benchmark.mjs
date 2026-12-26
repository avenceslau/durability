import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { changed, compare, script, wasm, worker } from './fixture.mjs';

try {
  const warmup = await compare(changed);
  const memory = warmup.headers.get('x-wasm-memory-bytes');
  const report = await warmup.json();
  assert.equal(report.breaking_changes[0].type, 'ParameterTypeChanged');

  const samples = await Array.fromAsync({ length: 30 }, async () => {
    const start = performance.now();
    const response = await compare(changed);
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    return performance.now() - start;
  });
  samples.sort((a, b) => a - b);
  const median = (samples[14] + samples[15]) / 2;
  console.log(
    `Wasm ${wasm.length} B (${gzipSync(wasm).length} gzip), JS ${Buffer.byteLength(script)} B (${gzipSync(script).length} gzip), linear memory ${memory} B`
  );
  console.log(
    `30 warm dispatches: median ${median.toFixed(2)} ms, p95 ${samples[28].toFixed(2)} ms`
  );
} finally {
  await worker.dispose();
}
