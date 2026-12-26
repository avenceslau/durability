import { openGitHub } from './index.ts';

async function sample(revision) {
  const { configs, paths, sha, skipped } = revision;
  const config = configs[0];
  const directory = config?.slice(0, config.lastIndexOf('/') + 1);

  const source = paths.find(
    (path) =>
      path.startsWith(directory) &&
      path.endsWith('.ts') &&
      !path.endsWith('.d.ts')
  );

  const samples = [config, source].filter(Boolean);
  await Promise.all(samples.map((path) => revision.read(path)));

  return {
    sha,
    files: paths.length,
    configs: configs.length,
    manifests: paths.filter((path) => /(^|\/)package\.json$/.test(path)).length,
    skipped: skipped.length,
    samples,
  };
}

const [, , url] = process.argv;
const start = performance.now();
const input = await openGitHub({ url });

console.log({
  head: await sample(input.head),
  base: input.base ? await sample(input.base) : null,
  ...input.usage,
  ms: Math.round(performance.now() - start),
});
