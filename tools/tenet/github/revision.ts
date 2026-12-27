import { GitHubError, type GitHubClient, type Json } from './client.ts';

const maxTreeEntries = 16_000;
const maxPathCodeUnits = 1024;

function isRecord(metadata: Json): metadata is Record<string, Json> {
  return (
    metadata !== null &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata)
  );
}

export function record(metadata: Json) {
  if (!isRecord(metadata)) {
    throw new GitHubError('invalid_response', 'Invalid GitHub metadata');
  }

  return metadata;
}

export function isString(json: Json): json is string {
  return typeof json === 'string';
}

export function objectId(sha: Json): string {
  if (!isString(sha) || !/^[a-f\d]{40}$/.test(sha)) {
    throw new GitHubError('invalid_response', 'Invalid GitHub object ID');
  }

  return sha;
}

type Commit = {
  repository: string;
  sha: string;
  reason: string;
};

export type GitHubRevision = Commit & {
  url: string;
  readonly paths: readonly string[];
  readonly configs: readonly string[];
  readonly skipped: readonly string[];
  has(path: string): boolean;
  fileUrl(path: string, line?: number): string;
  read(path: string): Promise<string>;
};

// Mirror find_wrangler_configs, not its directory exclusions when resolving imports.
function isConfig(path: string) {
  const parts = path.split('/');
  const name = parts.pop()!;

  return (
    /^(wrangler\.(toml|jsonc?)|cloudflare\.config\.ts)$/.test(name) &&
    !parts.some((part) => part.startsWith('.') || part === 'node_modules')
  );
}

function validSize(bytes: Json): bytes is number {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0;
}

function indexTree(response: Json) {
  const { tree, truncated } = record(response);

  if (truncated !== false || !Array.isArray(tree)) {
    throw new GitHubError('truncated', 'Incomplete GitHub tree');
  }

  if (tree.length > maxTreeEntries) {
    throw new GitHubError(
      'limit',
      `GitHub tree exceeds ${maxTreeEntries} entries`
    );
  }

  const seen = new Set<string>();
  const blobs = new Map<string, { sha: string; size: number }>();
  const skipped: string[] = [];

  for (const entry of tree) {
    const { type, mode, path, size, sha: id } = record(entry);

    if (
      !isString(path) ||
      path.length > maxPathCodeUnits ||
      path.includes('\\') ||
      path.includes('\0') ||
      /[\ud800-\udfff]/u.test(path) ||
      path.split('/').some((part) => !part || part === '.' || part === '..') ||
      seen.has(path)
    ) {
      throw new GitHubError(
        'invalid_response',
        'Invalid or duplicate GitHub path'
      );
    }

    seen.add(path);

    if (type === 'tree' && mode === '040000') {
      continue;
    }

    if (
      (type === 'blob' && mode === '120000') ||
      (type === 'commit' && mode === '160000')
    ) {
      skipped.push(path);
      continue;
    }

    if (
      type !== 'blob' ||
      (mode !== '100644' && mode !== '100755') ||
      !validSize(size)
    ) {
      throw new GitHubError('invalid_response', 'Invalid GitHub tree entry');
    }

    blobs.set(path, { sha: objectId(id), size });
  }

  return { blobs, skipped };
}

export async function revision(
  client: GitHubClient,
  commit: Commit
): Promise<GitHubRevision> {
  const { repository, sha } = commit;
  const tree = await client.json(`${repository}/git/trees/${sha}?recursive=1`);
  const { blobs, skipped } = indexTree(tree);
  const paths = [...blobs.keys()].sort();
  const root = `https://github.com/${repository}`;

  function file(path: string) {
    const blob = blobs.get(path);

    if (!blob) {
      throw new GitHubError('missing_file', `Missing file: ${path}`);
    }

    const encoded = path.split('/').map(encodeURIComponent).join('/');

    return { blob, encoded };
  }

  return {
    ...commit,
    url: `${root}/commit/${sha}`,
    paths,
    configs: paths.filter(isConfig),
    skipped,
    has: (path) => blobs.has(path),
    fileUrl(path, line) {
      const { encoded } = file(path);

      return `${root}/blob/${sha}/${encoded}${line ? `#L${line}` : ''}`;
    },
    async read(path) {
      const { blob, encoded } = file(path);

      return client.blob(`${repository}/${sha}/${encoded}`, blob);
    },
  };
}
