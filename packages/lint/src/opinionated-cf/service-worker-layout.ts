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

type ServiceWorkerLayoutOption = {
  mode?: LayoutMode;
  roots?: string[];
};

type CachedDiscovery = {
  at: number;
  workers: WranglerConfigInfo[];
};

type LayoutFinding = {
  data: Record<string, string>;
  messageId: LayoutMessageId;
};

type ServiceLayoutSnapshot = {
  commonPrefixLength: number;
  currentSegments: string[];
  hasExplicitRoot: boolean;
  nonRootWorkerCount: number;
  serviceCount: number;
  serviceLabel: string;
  siblingsInServiceCount: number;
  workerLabel: string;
};

const MIN_WORKERS_PER_SERVICE = 2;
const MIN_SERVICE_AND_WORKER_DEPTH = 2;
const DISCOVERY_TTL_MS = 2_000;

const discoveryCache = new Map<string, CachedDiscovery>();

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

  if (!first || lists.length === 0) {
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

const displayPath = (
  fromDirectory: string,
  targetDirectory: string
): string => {
  const rel = relative(
    canonicalPath(fromDirectory),
    canonicalPath(targetDirectory)
  );

  return rel === '' ? '.' : rel.replace(/\\/g, '/');
};

const resolveScanRoot = (
  filePath: string,
  cwd: string,
  configuredRoots: string[] | undefined
): { hasExplicitRoot: boolean; scanRoot: string } | undefined => {
  if (configuredRoots && configuredRoots.length > 0) {
    const resolvedRoots = configuredRoots
      .map((entry) => canonicalPath(resolve(cwd, entry)))
      .sort((left, right) => right.length - left.length);

    const scanRoot = resolvedRoots.find((root) => isPathInside(root, filePath));

    return scanRoot ? { hasExplicitRoot: true, scanRoot } : undefined;
  }

  return isPathInside(cwd, filePath)
    ? { hasExplicitRoot: false, scanRoot: cwd }
    : undefined;
};

const checkServiceGrouping = (
  snapshot: ServiceLayoutSnapshot,
  isMissingServiceDir: boolean
): LayoutFinding | undefined => {
  if (isMissingServiceDir) {
    return {
      messageId: 'missingServiceDirectory',
      data: { worker: snapshot.workerLabel },
    };
  }

  if (snapshot.siblingsInServiceCount < MIN_WORKERS_PER_SERVICE) {
    return {
      messageId: 'singleWorkerService',
      data: {
        service: snapshot.serviceLabel,
        worker: snapshot.workerLabel,
      },
    };
  }

  return undefined;
};

const evaluateByMode = (
  mode: LayoutMode,
  snapshot: ServiceLayoutSnapshot
): LayoutFinding | undefined => {
  if (mode === 'single-service') {
    if (snapshot.serviceCount > 1) {
      return {
        messageId: 'inconsistentSingleService',
        data: {
          worker: snapshot.workerLabel,
          service: snapshot.serviceLabel,
        },
      };
    }

    return checkServiceGrouping(snapshot, false);
  }

  if (mode === 'multi-service') {
    const depthUnderServicesRoot =
      snapshot.hasExplicitRoot || snapshot.serviceCount === 1
        ? snapshot.currentSegments.length
        : snapshot.currentSegments.length - snapshot.commonPrefixLength;

    return checkServiceGrouping(
      snapshot,
      depthUnderServicesRoot < MIN_SERVICE_AND_WORKER_DEPTH
    );
  }

  if (snapshot.nonRootWorkerCount < MIN_WORKERS_PER_SERVICE) {
    return checkServiceGrouping(snapshot, false);
  }

  if (snapshot.serviceCount === 1) {
    return undefined;
  }

  return checkServiceGrouping(
    snapshot,
    snapshot.currentSegments.length - snapshot.commonPrefixLength <
      MIN_SERVICE_AND_WORKER_DEPTH
  );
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
    return {
      messageId: 'workerAtRoot',
      data: { worker: workerLabel },
    };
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

  const workersByService = new Map<string, WranglerConfigInfo[]>();

  for (const worker of nonRootWorkers) {
    const serviceDir = dirname(worker.directory);
    const serviceWorkers = workersByService.get(serviceDir) ?? [];
    serviceWorkers.push(worker);
    workersByService.set(serviceDir, serviceWorkers);
  }

  const serviceDir = dirname(currentWorker.directory);

  const allSegmentLists = nonRootWorkers.map((worker) =>
    pathSegments(scanRoot, worker.directory)
  );

  return evaluateByMode(mode, {
    commonPrefixLength: longestCommonPrefixLength(allSegmentLists),
    currentSegments,
    hasExplicitRoot,
    nonRootWorkerCount: nonRootWorkers.length,
    serviceCount: workersByService.size,
    serviceLabel: displayPath(scanRoot, serviceDir),
    siblingsInServiceCount: workersByService.get(serviceDir)?.length ?? 0,
    workerLabel,
  });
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
          roots: {
            type: 'array',
            items: { type: 'string' },
          },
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
    const rootMatch = resolveScanRoot(filePath, cwd, option?.roots);

    if (!rootMatch) {
      return {};
    }

    const workers = cachedWorkersInRoot(rootMatch.scanRoot);

    if (workers.length === 0) {
      return {};
    }

    const containingWorkers = workers
      .filter((worker) => isPathInside(worker.directory, filePath))
      .sort((left, right) => right.directory.length - left.directory.length);

    const currentWorker = containingWorkers[0];

    if (!currentWorker) {
      return {};
    }

    const canonicalEntrypoint = canonicalWorkerEntrypoint(currentWorker);

    if (
      canonicalEntrypoint &&
      canonicalPath(canonicalEntrypoint) !== filePath
    ) {
      return {};
    }

    return {
      Program(node: AstNode) {
        const finding = evaluateWorkerLayout(
          rootMatch.scanRoot,
          currentWorker,
          workers,
          mode,
          rootMatch.hasExplicitRoot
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
