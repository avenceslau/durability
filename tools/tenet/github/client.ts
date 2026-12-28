const requestTimeoutMs = 10_000;
const maxRequests = 48;
const maxBytes = 12 * 1024 * 1024;
const maxMetadataBytes = 5 * 1024 * 1024;
const maxBlobBytes = 512 * 1024;
const maxErrorBytes = 8 * 1024;

const httpStatus = {
  ok: 200,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  conflict: 409,
  unprocessableContent: 422,
  tooManyRequests: 429,
};

export type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json };

type ErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'rate_limit'
  | 'missing_history'
  | 'truncated'
  | 'limit'
  | 'missing_file'
  | 'invalid_response'
  | 'unavailable';

export class GitHubError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function httpError(response: Response, path: string, body = '') {
  const { status, headers } = response;

  if (
    status === httpStatus.tooManyRequests ||
    (status === httpStatus.forbidden &&
      (headers.get('x-ratelimit-remaining') === '0' ||
        headers.has('retry-after') ||
        /secondary rate limit/i.test(body)))
  ) {
    return new GitHubError(
      'rate_limit',
      'GitHub rate limit reached. Retry later.'
    );
  }

  const [, , endpoint] = path.split('/');

  if (status === httpStatus.notFound && endpoint === 'compare') {
    return new GitHubError(
      'missing_history',
      'Cannot compare the pinned pull request commits'
    );
  }

  if (
    status === httpStatus.unauthorized ||
    status === httpStatus.forbidden ||
    status === httpStatus.notFound
  ) {
    return new GitHubError(
      'not_found',
      'Private, inaccessible or missing GitHub resource'
    );
  }

  if (
    status === httpStatus.conflict ||
    status === httpStatus.unprocessableContent
  ) {
    return new GitHubError(
      'missing_history',
      'GitHub could not resolve the requested history'
    );
  }

  return new GitHubError('unavailable', `Unexpected GitHub status ${status}`);
}

export class GitHubClient {
  private requests = 0;
  private remainingRequests = maxRequests;
  private bytes = 0;
  private readonly fetcher: typeof fetch;
  private readonly blobs = new Map<
    string,
    { size: number; text: Promise<string> }
  >();
  private pending = Promise.resolve('');
  hasRetryableFailure = false;

  constructor(fetcher: typeof fetch) {
    this.fetcher = fetcher;
  }

  get usage() {
    return { requests: this.requests, bytes: this.bytes };
  }

  async json(path: string): Promise<Json> {
    const text = await this.request(path);

    try {
      return JSON.parse(text);
    } catch {
      throw new GitHubError('invalid_response', 'Invalid GitHub JSON');
    }
  }

  async blob(repository: string, sha: string, size: number): Promise<string> {
    if (size > maxBlobBytes) {
      throw new GitHubError(
        'limit',
        `GitHub blob exceeds ${maxBlobBytes} bytes`
      );
    }

    const path = `${repository}/git/blobs/${sha}`;
    const key = path.toLowerCase();
    const cached = this.blobs.get(key);

    if (cached && cached.size !== size) {
      throw new GitHubError(
        'invalid_response',
        'Conflicting sizes for the same GitHub blob'
      );
    }

    if (cached) {
      return cached.text;
    }

    const text = this.request(path, size);
    this.blobs.set(key, { size, text });

    return text;
  }

  private async request(path: string, size?: number): Promise<string> {
    if (!this.remainingRequests) {
      throw new GitHubError('limit', `Exceeded ${maxRequests} GitHub requests`);
    }

    this.remainingRequests--;

    const download = () => this.download(path, size);
    this.pending = this.pending.then(download, download);

    return this.pending;
  }

  private async download(path: string, size?: number): Promise<string> {
    const remaining = maxBytes - this.bytes;

    if (remaining <= 0 || (size !== undefined && size > remaining)) {
      throw new GitHubError('limit', `Exceeded ${maxBytes} GitHub bytes`);
    }

    try {
      // Calling fetch as a method of the client is an illegal invocation in workerd.
      const { fetcher } = this;
      this.requests++;

      const response = await fetcher(`https://api.github.com/repos/${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers: {
          Accept:
            size === undefined
              ? 'application/vnd.github+json'
              : 'application/vnd.github.raw+json',
          'User-Agent': 'tenet',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });

      const forbidden = response.status === httpStatus.forbidden;

      if (!response.body || (response.status !== httpStatus.ok && !forbidden)) {
        await response.body?.cancel();
        throw httpError(response, path);
      }

      const decoder = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      });

      const limit = forbidden ? maxErrorBytes : (size ?? maxMetadataBytes);
      let text = '';
      let bytes = 0;

      for await (const value of response.body) {
        bytes += value.byteLength;
        this.bytes += value.byteLength;

        if (bytes > remaining || bytes > limit) {
          throw new GitHubError(
            'limit',
            'GitHub response exceeds byte limit or declared size'
          );
        }

        text += decoder.decode(value, { stream: true });
      }

      text += decoder.decode();

      if (forbidden) {
        throw httpError(response, path, text);
      }

      if (size !== undefined && bytes !== size) {
        throw new GitHubError('truncated', 'Incomplete GitHub blob');
      }

      return text;
    } catch (error) {
      const failure =
        error instanceof GitHubError
          ? error
          : new GitHubError(
              'unavailable',
              'GitHub transfer failed or source is not UTF-8'
            );

      this.hasRetryableFailure ||= [
        'unavailable',
        'rate_limit',
        'truncated',
        'not_found',
      ].includes(failure.code);

      throw failure;
    }
  }
}
