import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflowEventsPlugin } from 'durability/experimental/workflows/vite';
import { build } from 'vite';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(
    fileURLToPath(new URL('../../.events-', import.meta.url))
  );
  await writeFile(
    join(root, 'video.workflow-events.ts'),
    `import { workflowEvents } from 'durability/experimental/workflows';
     import { label } from './private';
     export const progress = workflowEvents(event => ({
       type: 'progress', label: label(event.eventId), tag: 'projection-marker'
     }));
     export const status = workflowEvents(() => ({ type: 'ready' }));`
  );
  await writeFile(
    join(root, 'private.ts'),
    `export function label(id: number) { return 'worker-marker-' + id }`
  );
  await writeFile(
    join(root, 'app.ts'),
    `import { progress, status } from './video.workflow-events';
     export const watch = progress.subscribe;
     export const track = status.subscribe;`
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function bundle(
  target: 'client' | 'server',
  plugins = [workflowEventsPlugin()]
) {
  await build({
    root,
    plugins,
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: target === 'server',
      sourcemap: true,
      minify: false,
      lib: {
        entry: join(
          root,
          target === 'client' ? 'app.ts' : 'video.workflow-events.ts'
        ),
        formats: ['es'],
        fileName: 'bundle',
      },
    },
  });

  const directory = join(root, 'dist');
  const files = await readdir(directory, { recursive: true });
  expect(files.some((file) => file.endsWith('.map'))).toBe(true);

  const contents = await Promise.all(
    files.map((file) => readFile(join(directory, file), 'utf8'))
  );

  return contents.join('\n');
}

it('ships only the subscriber to the browser, including in source maps', async () => {
  const client = await bundle('client');
  expect(client).toContain('EventSource');
  expect(client).not.toMatch(
    /worker-marker|projection-marker|private\.ts|heartbeatIntervalMs/
  );

  const server = await bundle('server');
  expect(server).toContain('projection-marker');
  expect(server).toContain('worker-marker');
});

it('cannot resolve the projection factory in a browser without the plugin', async () => {
  await expect(bundle('client', [])).rejects.toThrow(/experimental\/workflows/);
});

it('rejects unrelated exports rather than shipping the original module', async () => {
  await writeFile(
    join(root, 'video.workflow-events.ts'),
    'export const progress = 42; export const status = 0;'
  );
  await expect(bundle('client')).rejects.toThrow(/workflowEvents/);
});
