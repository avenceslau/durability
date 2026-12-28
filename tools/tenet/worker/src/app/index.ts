import { DurableObject } from 'cloudflare:workers';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { Buffer } from 'node:buffer';
import * as v from 'valibot';
import { GitHubError, openGitHub } from '../../../github';
import { GitHubClient } from '../../../github/client';
import { analyze } from '../github/analyze';
import { httpStatus } from '../runtime';
import { preview } from './preview';

type Bindings = {
  WEBHOOK_SECRET: string;
  MOCK_GITHUB: Fetcher;
  PULLS: DurableObjectNamespace<PullRequest>;
};

const id = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const repository = v.object({
  id,
  full_name: v.pipe(
    v.string(),
    v.regex(/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i)
  ),
  private: v.literal(false),
});
const revision = v.object({
  sha: v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/)),
  repo: repository,
});
const pull = v.object({
  number: id,
  state: v.literal('open'),
  base: revision,
  head: revision,
});
const event = v.object({
  action: v.picklist(['opened', 'reopened', 'synchronize']),
  installation: v.object({ id }),
  repository,
  number: id,
  pull_request: pull,
});

type Event = v.InferOutput<typeof event>;

function matches(project: Event, current: Event['pull_request']) {
  const { repository, number, pull_request } = project;
  return (
    current.number === number &&
    current.base.sha === pull_request.base.sha &&
    current.head.sha === pull_request.head.sha &&
    [current.base, current.head].every(
      ({ repo }) =>
        repo.id === repository.id && repo.full_name === repository.full_name
    )
  );
}

async function verify(body: ArrayBuffer, signature: string, secret: string) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  return crypto.subtle.verify(
    'HMAC',
    key,
    Buffer.from(signature.slice('sha256='.length), 'hex'),
    body
  );
}

const app = new Hono<{ Bindings: Bindings }>();
const limit = bodyLimit({
  maxSize: 64 * 1024,
  onError: (context) =>
    context.json({ status: 'incomplete' }, httpStatus.payloadTooLarge),
});

app.post('/webhook', limit, async (context) => {
  const { req, env } = context;
  const signature = req.header('X-Hub-Signature-256') ?? '';
  const body = await req.arrayBuffer();
  if (!(await verify(body, signature, env.WEBHOOK_SECRET))) {
    return context.json({ status: 'unauthorized' }, httpStatus.unauthorized);
  }
  const delivery = v.safeParse(
    v.pipe(v.string(), v.uuid()),
    req.header('X-GitHub-Delivery')
  );
  if (!delivery.success || req.header('X-GitHub-Event') !== 'pull_request') {
    return context.json({ status: 'incomplete' }, httpStatus.badRequest);
  }
  let payload: unknown;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    payload = JSON.parse(decoder.decode(body));
  } catch {
    return context.json(
      { status: 'incomplete', error: 'Invalid JSON' },
      httpStatus.unprocessableContent
    );
  }
  const input = v.safeParse(event, payload);
  if (!input.success || !matches(input.output, input.output.pull_request)) {
    return context.json(
      { status: 'incomplete', error: 'Unsupported pull request' },
      httpStatus.unprocessableContent
    );
  }

  const { installation, repository, number } = input.output;
  const project = `${installation.id}:${repository.id}:${number}`;
  const response = await env.PULLS.getByName(project).check(
    input.output,
    delivery.output
  );
  return context.json(response);
});

export default app;

async function checkPullRequest(project: Event, transport: typeof fetch) {
  const { repository, number, pull_request } = project;
  const client = new GitHubClient(transport);
  const current = async () => {
    const metadata = await client.json(
      `${repository.full_name}/pulls/${number}`
    );
    return matches(project, v.parse(pull, metadata));
  };
  if (!(await current())) {
    return { status: 'stale' };
  }
  const source = await openGitHub(
    {
      url: `https://github.com/${repository.full_name}`,
      base: pull_request.base.sha,
      head: pull_request.head.sha,
    },
    transport
  );
  const report = await analyze(source);
  if (!(await current())) {
    return { status: 'stale' };
  }
  return { ...preview(report), retryable: source.hasRetryableFailure };
}

export class PullRequest extends DurableObject<Bindings> {
  private readonly inFlight = new Set<string>();

  async check(project: Event, delivery: string) {
    const { storage } = this.ctx;
    // The delivery header is unsigned. Also deduplicate the signed revision pair.
    const { base, head } = project.pull_request;
    const revisions = `${base.sha}:${head.sha}`;
    if (this.inFlight.has(delivery) || this.inFlight.has(revisions)) {
      return { status: 'duplicate' };
    }

    this.inFlight.add(delivery);
    this.inFlight.add(revisions);
    try {
      const seen = await storage.get([delivery, revisions]);
      if (seen.size) {
        return { status: 'duplicate' };
      }

      const response = await checkPullRequest(project, (url, init) =>
        this.env.MOCK_GITHUB.fetch(url, init)
      );
      if (response.status === 'stale') {
        await storage.put(delivery, true);
      } else if ('retryable' in response && !response.retryable) {
        await storage.put({ [delivery]: true, [revisions]: true });
      }
      return response;
    } catch (error) {
      return {
        status: 'incomplete',
        error: error instanceof GitHubError ? error.message : 'Analysis failed',
      };
    } finally {
      this.inFlight.delete(delivery);
      this.inFlight.delete(revisions);
    }
  }
}
