const requestTimeoutMs = 10_000;
const maxRequests = 48;
const maxBytes = 12 * 1024 * 1024;
const maxMetadataBytes = 5 * 1024 * 1024;
const maxBlobBytes = 512 * 1024;
const maxErrorBytes = 8 * 1024;
const hexDigitsPerByte = 2;
const maxCachedBlobs = 64;
const maxCachedBlobBytes = 128 * 1024;

type BlobInfo = { sha: string; size: number };

// Only completed, verified strings can be shared between Worker requests.
const verifiedBlobs = new Map<string, { size: number; text: string }>();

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

async function verifyAndCacheBlob({ sha, size }: BlobInfo, text: string) {
  const gitBlobBytes = new TextEncoder().encode(`blob ${size}\0${text}`);
  const digest = await crypto.subtle.digest('SHA-1', gitBlobBytes);

  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(hexDigitsPerByte, '0')
  ).join('');

  if (actual !== sha) {
    throw new GitHubError('invalid_response', 'GitHub blob ID mismatch');
  }

  if (size > maxCachedBlobBytes || verifiedBlobs.has(sha)) {
    return;
  }

  if (verifiedBlobs.size >= maxCachedBlobs) {
    verifiedBlobs.delete(verifiedBlobs.keys().next().value!);
  }

  verifiedBlobs.set(sha, { size, text });
}

export class GitHubClient {
  private requests = 0;
  private remainingRequests = maxRequests;
  private bytes = 0;
  private cachedBytes = 0;
  private readonly fetcher: typeof fetch;
  private readonly blobs = new Map<
    string,
    { size: number; text: Promise<string> }
  >();
  private pending = Promise.resolve('');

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

  async blob(path: string, blob: BlobInfo): Promise<string> {
    const { sha, size } = blob;

    if (size > maxBlobBytes) {
      throw new GitHubError(
        'limit',
        `GitHub blob exceeds ${maxBlobBytes} bytes`
      );
    }

    const cached = this.blobs.get(sha);

    if (cached && cached.size !== size) {
      throw new GitHubError(
        'invalid_response',
        'Conflicting sizes for the same GitHub blob'
      );
    }

    if (cached) {
      return cached.text;
    }

    const text = this.request(path, blob);
    this.blobs.set(sha, { size, text });

    return text;
  }

  private async request(path: string, blob?: BlobInfo): Promise<string> {
    if (!this.remainingRequests) {
      throw new GitHubError('limit', `Exceeded ${maxRequests} GitHub requests`);
    }

    this.remainingRequests--;

    const download = () => this.download(path, blob);
    this.pending = this.pending.then(download, download);

    return this.pending;
  }

  private async download(path: string, blob?: BlobInfo): Promise<string> {
    const size = blob?.size;
    const remaining = maxBytes - this.bytes - this.cachedBytes;

    if (remaining <= 0 || (size !== undefined && size > remaining)) {
      throw new GitHubError('limit', `Exceeded ${maxBytes} GitHub bytes`);
    }

    const cached = blob && verifiedBlobs.get(blob.sha);

    if (cached && cached.size !== size) {
      throw new GitHubError('invalid_response', 'Cached blob size mismatch');
    }

    if (cached) {
      this.cachedBytes += cached.size;

      return cached.text;
    }

    const root = blob
      ? 'https://raw.githubusercontent.com'
      : 'https://api.github.com/repos';

    const headers = new Headers({ 'User-Agent': 'tenet' });

    if (!blob) {
      headers.set('Accept', 'application/vnd.github+json');
      headers.set('X-GitHub-Api-Version', '2022-11-28');
    }

    try {
      // Calling fetch as a method of the client is an illegal invocation in workerd.
      const { fetcher } = this;
      this.requests++;

      const response = await fetcher(`${root}/${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
        headers,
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

      if (blob) {
        await verifyAndCacheBlob(blob, text);
      }

      return text;
    } catch (error) {
      if (error instanceof GitHubError) {
        throw error;
      }

      throw new GitHubError(
        'unavailable',
        'GitHub transfer failed or source is not UTF-8'
      );
    }
  }
}
