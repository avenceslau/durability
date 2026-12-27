import { createHash } from 'node:crypto';

export const repository = 'example/workers';
export const url = `https://github.com/${repository}`;
const shaHexDigits = 40;
export const head = 'a'.repeat(shaHexDigits);
export const base = 'b'.repeat(shaHexDigits);

export function fixture(headFiles, baseFiles) {
  const routes = new Map();
  const rawPaths = new Map();
  const requests = [];
  const parents = baseFiles ? [{ sha: base }] : [];
  routes.set(`${repository}/commits?per_page=1`, [{ sha: head, parents }]);

  function addTree(owner, commit, files) {
    const tree = [];

    for (const [path, content] of Object.entries(files)) {
      const size = Buffer.byteLength(content);

      const sha = createHash('sha1')
        .update(`blob ${size}\0`)
        .update(content)
        .digest('hex');

      const route = `${owner}/git/blobs/${sha}`;
      const encoded = path.split('/').map(encodeURIComponent).join('/');

      rawPaths.set(
        `https://raw.githubusercontent.com/${owner}/${commit}/${encoded}`,
        route
      );

      routes.set(route, content);
      tree.push({
        path,
        sha,
        size,
        type: 'blob',
        mode: '100644',
      });
    }

    const treeResponse = { tree, truncated: false };
    routes.set(`${owner}/git/trees/${commit}?recursive=1`, treeResponse);

    return treeResponse;
  }

  function addPull(number, metadata) {
    const comparison = `${repository}/compare/${metadata.base.sha}...${metadata.head.sha}?per_page=1&page=2`;
    routes.set(`${repository}/pulls/${number}`, metadata);
    routes.set(comparison, { merge_base_commit: { sha: base } });

    return comparison;
  }

  const headTree = addTree(repository, head, headFiles);

  if (baseFiles) {
    addTree(repository, base, baseFiles);
  }

  function fetcher(input, init) {
    const request = new Request(input, init);
    requests.push(request);
    const raw = rawPaths.get(request.url);

    const path =
      raw ?? request.url.replace('https://api.github.com/repos/', '');

    const reply = routes.get(path);

    if (!routes.has(path)) {
      return new Response(null, { status: 404 });
    }

    if (reply instanceof Response) {
      return reply;
    }

    return raw ? new Response(reply) : Response.json(reply);
  }

  return {
    requests,
    routes,
    headTree,
    addTree,
    addPull,
    fetcher,
  };
}
