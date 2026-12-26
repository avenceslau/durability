import * as v from 'valibot';

const requestTimeoutMs = 90_000;
const text = v.pipe(v.string(), v.nonEmpty());
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const messages = v.array(text);

const revision = v.object({
  repository: v.pipe(text, v.regex(/^[\w-]+\/[\w.-]+$/)),
  sha: v.pipe(text, v.regex(/^[a-f0-9]{40}$/i)),
  reason: text,
  partial: v.boolean(),
  gaps: messages,
  configs: messages,
  workers: v.array(
    v.object({
      config: text,
      name: v.optional(text),
      packageRoot: text,
      services: v.array(v.object({ binding: text, service: text })),
      objects: v.array(v.object({ name: text, class_name: text })),
      gaps: messages,
    })
  ),
  workersDiscovered: count,
  workersAnalyzed: count,
  methodsDiscovered: count,
  methodsAnalyzed: count,
});

const finding = v.object({
  type: text,
  class_name: text,
  method_name: v.optional(text),
  param_name: v.optional(text),
  reason: v.optional(text),
  file_path: text,
  url: v.pipe(
    text,
    v.regex(/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/blob\/[a-f0-9]{40}\//i)
  ),
});

const report = v.object({
  status: v.picklist([
    'breaking',
    'no_breaking_changes',
    'incomplete',
    'no_baseline',
    'no_workers',
  ]),
  scope: v.literal('explicit-rpc-signatures'),
  excluded: messages,
  base: v.nullable(revision),
  head: revision,
  findings: v.array(finding),
  usage: v.object({ requests: count, bytes: count }),
});

export type Report = v.InferOutput<typeof report>;

export type Analysis = { report?: Report; error?: string };

function incomplete(side: Report['head']) {
  return (
    side.partial ||
    side.gaps.length > 0 ||
    side.workers.some((worker) => worker.gaps.length > 0) ||
    side.workersDiscovered !== side.workers.length ||
    side.workersAnalyzed !== side.workersDiscovered ||
    side.methodsAnalyzed !== side.methodsDiscovered
  );
}

export function verdict({ status, base, head, findings }: Report) {
  if (!base) {
    return 'No baseline — head inventory only';
  }

  if (status === 'incomplete' || incomplete(base) || incomplete(head)) {
    return 'Incomplete analysis';
  }

  if (status === 'no_workers' && !base.workers.length && !head.workers.length) {
    return 'No Workers found';
  }

  if (status === 'breaking' && findings.length) {
    return 'Breaking changes found';
  }

  if (status !== 'no_breaking_changes' || findings.length) {
    return 'Incomplete analysis';
  }

  if (
    !base.workersAnalyzed ||
    !head.workersAnalyzed ||
    !base.methodsAnalyzed ||
    !head.methodsAnalyzed
  ) {
    return 'Incomplete analysis — no RPC methods to compare';
  }

  return 'No breaking changes in the RPC signatures checked';
}

export async function analyze(
  url: string,
  signal: AbortSignal
): Promise<Analysis> {
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  let response: Response;
  let body: unknown;

  try {
    response = await fetch('/github', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      body: JSON.stringify({ url }),
      signal: AbortSignal.any([signal, timeout]),
    });
    body = await response.json();
  } catch {
    return {
      error: timeout.aborted
        ? 'Analysis timed out. Try a smaller repository.'
        : 'Could not read the Tenet Worker response. Try again.',
    };
  }

  const failure = v.safeParse(v.object({ error: text }), body);

  if (failure.success) {
    return { error: failure.output.error };
  }

  const parsed = v.safeParse(report, body);

  if (response.status !== 200 || !parsed.success) {
    return { error: 'The Worker did not return a valid Tenet report.' };
  }

  return { report: parsed.output };
}
