import { appendFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';

export function linkWorkspace(checkout: string) {
  appendFileSync(join(checkout, '.git/info/exclude'), '\nnode_modules/\n');
  const packages = join(checkout, 'packages');
  const source = join(packages, 'shared');

  return ['api-worker', 'backend-worker'].map((worker) => {
    const scope = join(packages, worker, 'node_modules/@myorg');
    const link = join(scope, 'shared');

    mkdirSync(scope, { recursive: true });
    symlinkSync(relative(scope, source), link, 'dir');

    return { link, source };
  });
}
