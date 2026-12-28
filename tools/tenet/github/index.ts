import { GitHubClient, GitHubError } from './client.ts';
import { isString, objectId, record, revision } from './revision.ts';

export { GitHubError } from './client.ts';

export type { GitHubRevision } from './revision.ts';

export type GitHubInput = {
  url: string;
  base?: string;
  head?: string;
};

const repositoryPattern =
  /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;

function validRepository(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    repositoryPattern.test(name) &&
    !/\/(?:\.|\.\.)$|\.git$/i.test(name)
  );
}

function parse(input: GitHubInput) {
  const match =
    isString(input?.url) &&
    /^https:\/\/github\.com\/([^/]+\/[^/]+)(?:\/pull\/([1-9]\d{0,14}))?\/?$/.exec(
      input.url
    );

  if (!match || !validRepository(match[1])) {
    throw new GitHubError(
      'invalid_input',
      'Expected https://github.com/owner/repo or /pull/number'
    );
  }

  for (const ref of [input.base, input.head]) {
    if (ref === undefined) {
      continue;
    }

    if (
      !isString(ref) ||
      !/^[a-z\d_][a-z\d_./-]{0,254}$/i.test(ref) ||
      /\.\.|\/\.|\/\/|[./]$/.test(ref)
    ) {
      throw new GitHubError(
        'invalid_input',
        'Expected a branch, tag or commit SHA'
      );
    }
  }

  const [, repository, pull] = match;

  return { repository, pull };
}

async function commit(client: GitHubClient, repository: string, ref?: string) {
  const query = ref ? `&sha=${encodeURIComponent(ref)}` : '';
  const commits = await client.json(`${repository}/commits?per_page=1${query}`);

  if (!Array.isArray(commits) || !commits.length) {
    throw new GitHubError(
      'missing_history',
      'No commit at the requested revision'
    );
  }

  const first = record(commits[0]);
  const sha = objectId(first.sha);

  if (ref && /^[a-f\d]{40}$/i.test(ref) && ref.toLowerCase() !== sha) {
    throw new GitHubError(
      'missing_history',
      'GitHub did not return the requested commit'
    );
  }

  return { sha, parents: first.parents };
}

async function pullRequest(
  client: GitHubClient,
  repository: string,
  number: string
) {
  const metadata = record(await client.json(`${repository}/pulls/${number}`));
  const head = record(metadata.head);
  const fork = head.repo === null ? null : record(head.repo).full_name;

  if (fork !== null && !validRepository(fork)) {
    throw new GitHubError('invalid_response', 'Invalid GitHub fork');
  }

  return {
    repository: fork,
    sha: objectId(head.sha),
    base: objectId(record(metadata.base).sha),
    reason: `Pull request #${number} head`,
  };
}

async function resolve(client: GitHubClient, input: GitHubInput) {
  const { repository, pull } = parse(input);
  const pr = pull ? await pullRequest(client, repository, pull) : null;

  if (
    pr?.repository === null &&
    input.head &&
    !/^[a-f\d]{40}$/i.test(input.head)
  ) {
    throw new GitHubError(
      'missing_history',
      'Cannot resolve a symbolic head in a deleted fork'
    );
  }

  const headRepository = pr?.repository ?? repository;

  const tip =
    pr && !input.head ? pr : await commit(client, headRepository, input.head);

  const head = {
    repository: headRepository,
    sha: tip.sha,
    reason: input.head
      ? `Explicit head: ${input.head}`
      : (pr?.reason ?? 'Default branch HEAD'),
  };

  if (input.base) {
    const base = await commit(client, repository, input.base);

    return {
      head,
      base: {
        repository,
        sha: base.sha,
        reason: `Explicit base: ${input.base}`,
      },
    };
  }

  if (pr) {
    // Page two retains merge_base_commit but omits the potentially large file patches on page one.
    const comparison = record(
      await client.json(
        `${repository}/compare/${pr.base}...${head.sha}?per_page=1&page=2`
      )
    );

    if (!comparison.merge_base_commit) {
      throw new GitHubError(
        'missing_history',
        'No merge base for this pull request'
      );
    }

    const base = {
      repository,
      sha: objectId(record(comparison.merge_base_commit).sha),
      reason: `Merge base of ${pr.base} and ${head.sha}`,
    };

    return { head, base };
  }

  if (!('parents' in tip) || !Array.isArray(tip.parents)) {
    throw new GitHubError('missing_history', 'Missing parent history');
  }

  const base = tip.parents.length
    ? {
        repository,
        sha: objectId(record(tip.parents[0]).sha),
        reason: `First parent of ${head.sha}`,
      }
    : null;

  return { head, base };
}

export async function openGitHub(
  input: GitHubInput,
  fetcher: typeof fetch = fetch
) {
  const client = new GitHubClient(fetcher);
  const { head, base } = await resolve(client, input);

  return {
    head: await revision(client, head),
    base: base ? await revision(client, base) : null,
    get usage() {
      return client.usage;
    },
    get hasRetryableFailure() {
      return client.hasRetryableFailure;
    },
  };
}
