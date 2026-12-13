import { dirname, isAbsolute, relative, resolve } from 'node:path';

import type { AstNode, RuleContext } from '../ast.ts';
import {
  canonicalPath,
  canonicalWorkerEntrypoint,
  discoverWorkersInRoot,
  pathSegments,
  type WranglerConfigInfo,
} from './wrangler.ts';

type LayoutMode = 'auto' | 'single-service' | 'multi-service';

type LayoutMessageId =
  | 'workerAtRoot'
  | 'nestedWorker'
  | 'singleWorkerService'
  | 'missingServiceDirectory'
  | 'inconsistentSingleService';

type ServiceWorkerLayoutOption = { mode?: LayoutMode; roots?: string[] };

type LayoutFinding = {
  data: Record<string, string>;
  messageId: LayoutMessageId;
};

const MIN_WORKERS_PER_SERVICE = 2;
const MIN_SERVICE_AND_WORKER_DEPTH = 2;
const DISCOVERY_TTL_MS = 2_000;

const discoveryCache = new Map<
  string,
  { at: number; workers: WranglerConfigInfo[] }
>();

const cachedWorkersInRoot = (rootDirectory: string): WranglerConfigInfo[] => {
  const key = canonicalPath(rootDirectory);
  const now = Date.now();
  const cached = discoveryCache.get(key);

  if (cached && now - cached.at < DISCOVERY_TTL_MS) {
    return cached.workers;
  }

  const workers = discoverWorkersInRoot(key);
  discoveryCache.set(key, { at: now, workers });

  return workers;
};

const isPathInside = (parentDir: string, targetPath: string): boolean => {
  const rel = relative(canonicalPath(parentDir), canonicalPath(targetPath));

  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const isStrictAncestorPath = (parentDir: string, childDir: string): boolean => {
  const rel = relative(canonicalPath(parentDir), canonicalPath(childDir));

  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

const longestCommonPrefixLength = (lists: string[][]): number => {
  const first = lists[0];

  if (!first) {
    return 0;
  }

  let length = first.length;

  for (const list of lists.slice(1)) {
    let matched = 0;

    while (
      matched < length &&
      matched < list.length &&
      first[matched] === list[matched]
    ) {
      matched += 1;
    }

    length = matched;
  }

  return length;
};

const displayPath = (fromDir: string, targetDir: string): string => {
  const rel = relative(canonicalPath(fromDir), canonicalPath(targetDir));

  return rel === '' ? '.' : rel.replace(/\\/g, '/');
};

const evaluateWorkerLayout = (
  scanRoot: string,
  currentWorker: WranglerConfigInfo,
  workers: WranglerConfigInfo[],
  mode: LayoutMode,
  hasExplicitRoot: boolean
): LayoutFinding | undefined => {
  const currentSegments = pathSegments(scanRoot, currentWorker.directory);
  const workerLabel = displayPath(scanRoot, currentWorker.directory);

  if (currentSegments.length === 0) {
    return { messageId: 'workerAtRoot', data: { worker: workerLabel } };
  }

  const nestedOther = workers.find(
    (other) =>
      other.directory !== currentWorker.directory &&
      (isStrictAncestorPath(currentWorker.directory, other.directory) ||
        isStrictAncestorPath(other.directory, currentWorker.directory))
  );

  if (nestedOther) {
    return {
      messageId: 'nestedWorker',
      data: {
        worker: workerLabel,
        other: displayPath(scanRoot, nestedOther.directory),
      },
    };
  }

  const nonRootWorkers = workers.filter(
    (worker) => pathSegments(scanRoot, worker.directory).length > 0
  );

  const workersByService = new Map<string, number>();

  for (const worker of nonRootWorkers) {
    const dir = dirname(worker.directory);
    workersByService.set(dir, (workersByService.get(dir) ?? 0) + 1);
  }

  const serviceDir = dirname(currentWorker.directory);
  const serviceLabel = displayPath(scanRoot, serviceDir);
  const siblingsCount = workersByService.get(serviceDir) ?? 0;

  const singleWorkerFinding = (): LayoutFinding | undefined =>
    siblingsCount < MIN_WORKERS_PER_SERVICE
      ? {
          messageId: 'singleWorkerService',
          data: { service: serviceLabel, worker: workerLabel },
        }
      : undefined;

  if (mode === 'single-service') {
    return workersByService.size > 1
      ? {
          messageId: 'inconsistentSingleService',
          data: { worker: workerLabel, service: serviceLabel },
        }
      : singleWorkerFinding();
  }

  if (mode === 'auto' && nonRootWorkers.length < MIN_WORKERS_PER_SERVICE) {
    return singleWorkerFinding();
  }

  if (mode === 'auto' && workersByService.size === 1) {
    return undefined;
  }

  const commonPrefixLen = longestCommonPrefixLength(
    nonRootWorkers.map((worker) => pathSegments(scanRoot, worker.directory))
  );

  const depthUnderRoot =
    mode === 'multi-service' && (hasExplicitRoot || workersByService.size === 1)
      ? currentSegments.length
      : currentSegments.length - commonPrefixLen;

  if (depthUnderRoot < MIN_SERVICE_AND_WORKER_DEPTH) {
    return {
      messageId: 'missingServiceDirectory',
      data: { worker: workerLabel },
    };
  }

  return singleWorkerFinding();
};

export const serviceWorkerLayoutRule = {
  meta: {
    type: 'suggestion' as const,
    docs: {
      category: 'opinionated-cf',
      description:
        'Require each service to consist of multiple Workers in sibling directories, with each service grouped in its own directory in multi-service repositories.',
    },
    schema: [
      {
        type: 'object',
        properties: {
          roots: { type: 'array', items: { type: 'string' } },
          mode: {
            type: 'string',
            enum: ['auto', 'single-service', 'multi-service'],
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      workerAtRoot:
        'Worker "{{worker}}" is placed at the repository root instead of in its own Worker directory. Place each Worker in its own directory and split a service into multiple Workers.',
      nestedWorker:
        'Worker "{{worker}}" is nested with another Worker directory ({{other}}). Each Worker must live in its own sibling directory.',
      singleWorkerService:
        'Service "{{service}}" contains only one Worker ({{worker}}). A service should have multiple Workers, each in its own directory.',
      missingServiceDirectory:
        'Worker "{{worker}}" is not grouped inside a service directory containing multiple Workers (for example <service>/<worker>).',
      inconsistentSingleService:
        'Workers in single-service mode must share one service directory, each in its own Worker folder; "{{worker}}" is in "{{service}}".',
    },
  },
  create(context: RuleContext<LayoutMessageId, ServiceWorkerLayoutOption>) {
    const rawFilename = context.physicalFilename ?? context.filename;

    if (!rawFilename) {
      return {};
    }

    const filePath = canonicalPath(rawFilename);
    const cwd = canonicalPath(context.cwd ?? process.cwd());
    const option = context.options?.[0];
    const mode: LayoutMode = option?.mode ?? 'auto';
    const roots = option?.roots;
    const hasExplicitRoot = Boolean(roots && roots.length > 0);

    const scanRoot = hasExplicitRoot
      ? roots
          ?.map((entry) => canonicalPath(resolve(cwd, entry)))
          .sort((a, b) => b.length - a.length)
          .find((root) => isPathInside(root, filePath))
      : isPathInside(cwd, filePath)
        ? cwd
        : undefined;

    if (!scanRoot) {
      return {};
    }

    const workers = cachedWorkersInRoot(scanRoot);

    const currentWorker = workers
      .filter((worker) => isPathInside(worker.directory, filePath))
      .sort((a, b) => b.directory.length - a.directory.length)[0];

    if (!currentWorker) {
      return {};
    }

    const entrypoint = canonicalWorkerEntrypoint(currentWorker);

    if (entrypoint && canonicalPath(entrypoint) !== filePath) {
      return {};
    }

    return {
      Program(node: AstNode) {
        const finding = evaluateWorkerLayout(
          scanRoot,
          currentWorker,
          workers,
          mode,
          hasExplicitRoot
        );

        if (finding) {
          context.report({
            node,
            messageId: finding.messageId,
            data: finding.data,
          });
        }
      },
    };
  },
};
