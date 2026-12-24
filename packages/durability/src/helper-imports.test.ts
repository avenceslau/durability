import { resolve } from 'node:path';
import { build } from 'vite';
import { expect, it } from 'vitest';

it('bundles standalone helpers without the Durable Object runtimes', async () => {
  const rendered: string[] = [];
  const exports: string[] = [];

  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: {
        entry: resolve(import.meta.dirname, '../tests/helper-imports.ts'),
        formats: ['es'],
      },
    },
    plugins: [
      {
        name: 'inspect-helper-imports',
        renderChunk(_, chunk) {
          exports.push(...chunk.exports);

          for (const [id, info] of Object.entries(chunk.modules)) {
            if (info.renderedLength > 0) {
              rendered.push(id);
            }
          }
        },
      },
    ],
  });

  expect(exports.sort()).toEqual([
    'MachineActionError',
    'SocketInputError',
    'event',
    'every',
    'maxLogBytes',
    'maxMemoBytes',
    'maxMemosPerRecord',
  ]);
  expect(rendered.join('\n')).not.toMatch(
    /node_modules\/(valibot|xstate)\/|src\/(alarms|log|memoize|socket|machine|scheduler)\/index\.ts/u
  );
});
