import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite-plus';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    lintPlugin: string;
  }
}

export default async function setup(project: TestProject) {
  if (project.config.watch) {
    project.provide(
      'lintPlugin',
      fileURLToPath(new URL('./index.ts', import.meta.url))
    );

    return;
  }

  // Avoid repeating TypeScript and module loading in each Oxlint subprocess.
  const directory = mkdtempSync(join(tmpdir(), 'durability-lint-plugin-'));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });

  try {
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: 'src/index.ts',
        outDir: directory,
        rolldownOptions: { output: { entryFileNames: 'index.mjs' } },
      },
    });
    project.provide('lintPlugin', join(directory, 'index.mjs'));
  } catch (error) {
    cleanup();
    throw error;
  }

  return cleanup;
}
