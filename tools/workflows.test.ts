import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Job = {
  if?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps?: { env?: Record<string, string>; run?: string }[];
};

type Workflow = {
  on: { push?: { branches: string[] }; pull_request?: null };
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

const repository = new URL('../', import.meta.url);
const directory = new URL('.github/workflows/', repository);
const workflows = readdirSync(directory);

const source = (file: string) => readFileSync(new URL(file, directory), 'utf8');

function workflow(file: string) {
  const parsed: Workflow = parse(source(file), { merge: true });

  expect(parsed).toMatchObject({
    on: expect.any(Object),
    jobs: expect.any(Object),
  });

  return parsed;
}

describe('remote cache workflow', () => {
  const { jobs, on, permissions } = workflow('remote-cache.yaml');

  const cacheUrls = (job: string) =>
    (jobs[job]?.steps ?? []).flatMap(
      ({ env }) => env?.['VP_REMOTE_CACHE_URL'] ?? []
    );

  it('is the only one that names a cache endpoint', () => {
    const files = workflows.filter((file) =>
      /VP_REMOTE_CACHE_URL|--remote-cache/.test(source(file))
    );

    expect(files).toEqual(['remote-cache.yaml']);
  });

  it('uploads to main only from pushes to main', () => {
    expect(on).toEqual({ push: { branches: ['main'] }, pull_request: null });
    expect(permissions).toEqual({ contents: 'read' });
    expect(Object.keys(jobs)).toEqual(['main', 'pull-request']);

    expect(jobs['main']?.if).toMatch(/^github\.event_name == 'push' && /);

    expect(cacheUrls('main')).toEqual(['${{ vars.REMOTE_CACHE_URL }}']);
  });

  it('gives each pull request its own cache, and skips forks', () => {
    expect(cacheUrls('pull-request')).toEqual([
      '${{ vars.REMOTE_CACHE_URL }}/pulls/${{ github.event.pull_request.number }}',
    ]);

    expect(jobs['pull-request']?.if).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository &&'
    );
  });

  it('gives secrets only to the step that runs the tasks', () => {
    for (const job of Object.values(jobs)) {
      expect(JSON.stringify(job.env ?? {})).not.toContain('secrets.');

      const steps = (job.steps ?? []).filter((step) =>
        JSON.stringify(step).includes('secrets.')
      );

      expect(steps).toHaveLength(1);
      expect(steps[0]?.run).toMatch(/^(pnpm exec vp run .*\n){3}$/);
    }
  });

  it('is skipped until an endpoint is configured', () => {
    for (const job of Object.values(jobs)) {
      expect(job.if).toMatch(/&& vars\.REMOTE_CACHE_URL != ''$/);
    }
  });
});

describe('published output', () => {
  it.each([
    'docs-deploy.yaml',
    'docs-preview.yaml',
    'docs.yaml',
    'package-previews.yaml',
    'release-tenet.yaml',
    'release.yaml',
  ])('%s turns the remote cache off', (file) => {
    expect(workflow(file).env?.['VP_REMOTE_CACHE']).toBe('off');
  });

  it('releases packages without any task cache', () => {
    // SAFETY: pnpm requires the scripts in package.json to be strings.
    const { scripts } = JSON.parse(
      readFileSync(new URL('package.json', repository), 'utf8')
    ) as { scripts: Record<string, string> };

    expect(scripts['release']).toMatch(/^vp run -r --no-cache repo:build && /);
  });
});
