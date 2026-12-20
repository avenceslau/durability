import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { repositoryName } from '../repository.ts';
import { objectKey } from '../worker/storage.ts';

test('repository selection uses override, Actions, then the head origin', (context) => {
  const head = mkdtempSync(join(tmpdir(), 'tenet-origin-'));
  context.after(() => rmSync(head, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: head });

  const setOrigin = (value: string) =>
    execFileSync('git', ['config', '--local', 'remote.origin.url', value], {
      cwd: head,
    });

  assert.equal(repositoryName(head, {}), null);

  for (const origin of [
    'https://GitHub.com/Acme/Payments.git',
    'https://user@github.com:443/Acme/Payments/',
    'ssh://git@github.com:22/Acme/Payments.git',
    'git@github.com:Acme/Payments.git',
    'github.com:Acme/Payments',
  ]) {
    setOrigin(origin);
    assert.equal(repositoryName(head, {}), 'github.com/Acme/Payments');
  }

  const nested = join(head, 'not-a-checkout');
  mkdirSync(nested);
  assert.equal(repositoryName(nested, {}), null);

  const actions = { GITHUB_REPOSITORY: 'acme/payments' };

  const enterprise = {
    ...actions,
    GITHUB_SERVER_URL: 'https://Git.Example.org/',
  };

  assert.equal(repositoryName(head, actions), 'github.com/acme/payments');
  assert.equal(
    repositoryName(head, enterprise),
    'git.example.org/acme/payments'
  );
  assert.equal(
    repositoryName(head, {
      ...enterprise,
      TENET_CACHE_REPO: 'other.example.org/A/B',
    }),
    'other.example.org/A/B'
  );

  for (const env of [
    { ...enterprise, TENET_CACHE_REPO: '../bad' },
    { ...actions, GITHUB_SERVER_URL: 'https://git.example.org/other' },
    { GITHUB_REPOSITORY: 'acme/%2epayments' },
  ]) {
    assert.equal(repositoryName(head, env), null);
  }

  for (const origin of [
    '/tmp/checkouts/local',
    'file:///home/dev/repo',
    'github.com/acme/payments',
    'https://github.com/acme/../other/project',
    'https://github.com/acme/%2fother',
    'https://github.com/acme/payments?extra',
    'ssh://git@forge.example.com:2222/acme/payments',
    'ssh://alias/acme/payments',
  ]) {
    setOrigin(origin);
    assert.equal(repositoryName(head, {}), null);
  }

  setOrigin('https://github.com/acme/payments.git');
  execFileSync(
    'git',
    ['config', '--add', 'remote.origin.url', 'git@forge.test:other/repo'],
    {
      cwd: head,
    }
  );

  assert.equal(repositoryName(head, {}), null);
});

test('both ends reject ambiguous components without URL normalization', () => {
  const digest = 'a'.repeat(64);

  for (const path of [
    'acme/payments',
    '/tmp/org/project',
    'https://github.com/acme/payments',
    'user@github.com/acme/payments',
    'github.com//project',
    'github.com/acme/../other/project',
    'github.com/acme/%2e%2e',
    'github.com/a%2Fb/project',
    'github.com/acme/project.git',
    'github.com/acme/Foo Bar',
    'github.com/acme/Project#other',
    'github.com/acme/a\\b',
    'github.com/acme/é',
    'github.com/acme/' + 'a'.repeat(129),
  ]) {
    assert.equal(repositoryName('.', { TENET_CACHE_REPO: path }), null);
    assert.equal(
      objectKey('team', `https://cache.test/v1/results/${path}/${digest}`),
      null
    );
  }
});
