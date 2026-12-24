// Reads config paths as JSON from stdin and writes their Wrangler equivalents to
// the file named by the last argument, because configs can print to stdout.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The project depends on a tool that brings the loader along. Package managers
// that isolate dependencies only expose it to that tool.
const providers = ['cf/config', '@cloudflare/vite-plugin', 'wrangler'];

function findLoader(config: string) {
  const parents = [() => config];

  for (const provider of providers) {
    parents.push(() => import.meta.resolve(provider, config));
  }

  for (const parent of parents) {
    try {
      return import.meta.resolve('@cloudflare/config', parent());
    } catch {
      // Try the next provider.
    }
  }

  throw new Error(
    'Cannot find @cloudflare/config. Are dependencies installed?'
  );
}

async function load(path: string) {
  const { loadAndParseConfig, convertToWranglerConfig } = await import(
    findLoader(pathToFileURL(path).href)
  );

  const { config } = await loadAndParseConfig(path, {
    isPreview: false,
    mode: undefined,
  });

  return convertToWranglerConfig(config);
}

const results = [];

for (const path of JSON.parse(readFileSync(0, 'utf8'))) {
  try {
    results.push({ config: await load(path) });
  } catch (error) {
    results.push({
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const output = process.argv.at(-1);

if (!output) {
  throw new Error('Expected an output path');
}

writeFileSync(output, JSON.stringify(results));

// Configs can leave timers or connections open.
process.exit();
