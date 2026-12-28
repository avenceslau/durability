import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import * as v from 'valibot';
import { GitHubError, openGitHub } from '../../../github';
import { discover, load, type RpcClass, type Worker } from './discovery';
import { compare, httpStatus } from '../runtime';

type Source = Awaited<ReturnType<typeof openGitHub>>;
type Inventory = Awaited<ReturnType<typeof discover>>;

type Change = {
  type: string;
  class_name: string;
  file_path: string;
  location?: { line: number; column: number };
};

type Report = {
  coverage: { base: RpcClass[]; head: RpcClass[] };
  breaking_changes: Change[];
};

function checkBindings(worker: Worker, workers: Worker[]) {
  const bindings = [
    ...worker.services.map((service) => ({
      ...service,
      kind: 'WorkerEntrypoint',
    })),
    ...worker.objects.map(({ name, script_name, class_name }) => ({
      binding: name,
      service: script_name,
      entrypoint: class_name,
      kind: 'DurableObject',
    })),
  ];
  const names = new Set<string>();
  for (const { binding, service, entrypoint, kind } of bindings) {
    if (names.has(binding)) {
      worker.gaps.push(`Duplicate binding ${binding}`);
    }
    names.add(binding);
    const targets = service
      ? workers.filter((target) => target.name === service)
      : [worker];
    if (targets.length !== 1) {
      worker.gaps.push(`Unresolved Worker for binding ${binding}`);
      continue;
    }
    if (
      !entrypoint ||
      !targets[0].discovered.some(
        (rpc) => rpc.name === entrypoint && rpc.kind === kind
      )
    ) {
      worker.gaps.push(`Unresolved RPC entrypoint for binding ${binding}`);
    }
  }
}

function summarize(inventory: Inventory) {
  const { workers, gaps } = inventory;
  for (const worker of workers) {
    checkBindings(worker, workers);
  }
  const classes = workers.flatMap((worker) => worker.discovered);
  const analyzed = workers.flatMap((worker) => worker.analyzed);
  return {
    ...inventory,
    partial:
      gaps.length > 0 || workers.some((worker) => worker.gaps.length > 0),
    workersDiscovered: workers.length,
    workersAnalyzed: workers.filter((worker) => worker.analyzed.length).length,
    methodsDiscovered: classes.reduce(
      (count, rpc) => count + rpc.methods.length,
      0
    ),
    methodsAnalyzed: analyzed.reduce(
      (count, rpc) => count + rpc.methods.length,
      0
    ),
  };
}

async function compareWorker(source: Source, before?: Worker, after?: Worker) {
  const base = before && source.base && (await load(source.base, before));
  const head = after && (await load(source.head, after));
  if (!source.base) {
    return [];
  }
  if (!before || !after) {
    before?.gaps.push('Worker missing from head');
    after?.gaps.push('Worker missing from base');
    return [];
  }
  if (!base || !head) {
    return [];
  }
  if (before.name !== after.name) {
    after.gaps.push('Worker name changed; deployment identity not checked');
  }
  if (
    JSON.stringify(before.services) !== JSON.stringify(after.services) ||
    JSON.stringify(before.objects) !== JSON.stringify(after.objects)
  ) {
    after.gaps.push('Bindings changed; caller impact not checked');
  }

  const input = new TextEncoder().encode(JSON.stringify({ base, head }));
  const comparison = await compare(input).json<Report | { error: string }>();
  if ('error' in comparison) {
    const { error } = comparison;
    if (error.startsWith('base:')) {
      before.gaps.push(error);
    } else if (error.startsWith('head:')) {
      after.gaps.push(error);
    } else {
      const gap = `Both revisions: ${error}`;
      before.gaps.push(gap);
      after.gaps.push(gap);
    }
    return [];
  }

  before.analyzed = comparison.coverage.base;
  after.analyzed = comparison.coverage.head;
  const baseline = source.base;
  return comparison.breaking_changes.map((change) => {
    const removed = change.type === 'ClassRemoved';
    const revision = removed ? baseline : source.head;
    const line = removed
      ? before.discovered.find((rpc) => rpc.name === change.class_name)?.line
      : change.location?.line;
    return {
      config: after.config,
      ...change,
      url: revision.fileUrl(change.file_path, line ?? undefined),
    };
  });
}

function status(
  base: ReturnType<typeof summarize> | null,
  head: ReturnType<typeof summarize>,
  changes: number
) {
  if (!base) {
    return 'no_baseline';
  }
  if (base.partial || head.partial) {
    return 'incomplete';
  }
  if (!base.workers.length && !head.workers.length) {
    return 'no_workers';
  }
  return changes ? 'breaking' : 'no_breaking_changes';
}

async function analyze(source: Source) {
  const previous = source.base && (await discover(source.base));
  const current = await discover(source.head);
  const configs = new Set([
    ...(previous?.workers ?? []).map((worker) => worker.config),
    ...current.workers.map((worker) => worker.config),
  ]);
  const findings = [];
  for (const config of configs) {
    const before = previous?.workers.find((worker) => worker.config === config);
    const after = current.workers.find((worker) => worker.config === config);
    findings.push(...(await compareWorker(source, before, after)));
  }

  const base = previous && summarize(previous);
  const head = summarize(current);
  return {
    scope: 'explicit-rpc-signatures',
    excluded: ['type inference', 'caller impact', 'forward compatibility'],
    status: status(base, head, findings.length),
    base,
    head,
    findings,
    usage: source.usage,
  };
}

const request = v.strictObject({
  url: v.string(),
  head: v.optional(v.string()),
  base: v.optional(v.string()),
});
const limit = bodyLimit({
  maxSize: 4096,
  onError: (context) =>
    context.json(
      { status: 'incomplete', error: 'Request exceeds 4 KiB' },
      httpStatus.payloadTooLarge
    ),
});

export const github = new Hono();

github.post('/', limit, async (context) => {
  let body;
  try {
    body = await context.req.json();
  } catch {
    return context.json(
      { status: 'incomplete', error: 'Invalid JSON request' },
      httpStatus.badRequest
    );
  }

  const input = v.safeParse(request, body);
  if (!input.success) {
    return context.json(
      {
        status: 'incomplete',
        error: 'Expected url and optional base/head refs',
      },
      httpStatus.badRequest
    );
  }

  try {
    const source = await openGitHub(input.output);
    return context.json(await analyze(source));
  } catch (error) {
    if (error instanceof GitHubError) {
      return context.json(
        { status: 'incomplete', code: error.code, error: error.message },
        error.code === 'invalid_input'
          ? httpStatus.badRequest
          : httpStatus.unprocessableContent
      );
    }
    return context.json(
      { status: 'incomplete', error: 'Analysis failed' },
      httpStatus.internalServerError
    );
  }
});
