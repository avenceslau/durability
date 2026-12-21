import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(repoDir, '../../..');
const pluginPath = fileURLToPath(new URL('./index.ts', import.meta.url));
const oxlintPath = resolve(repoRoot, 'node_modules/.bin/oxlint');

const lintSource = (source: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'durability-repo-lint-'));
  const targetPath = join(directory, 'subject.ts');
  const configPath = join(directory, '.oxlintrc.json');

  writeFileSync(targetPath, source);
  writeFileSync(
    configPath,
    JSON.stringify({
      jsPlugins: [{ name: 'repo', specifier: pluginPath }],
      rules: {
        'no-unused-vars': 'off',
        'repo/no-undefined-resolved-config': 'error',
      },
    })
  );

  try {
    const result = spawnSync(
      oxlintPath,
      ['--config', configPath, '--format', 'unix', targetPath],
      { cwd: directory, encoding: 'utf8' }
    );

    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

describe('repo/no-undefined-resolved-config', () => {
  it('catches the semaphore lease regression and allows normalized null config', () => {
    const failing = lintSource(`
      export type SemaphoreLeaseOptions = { ttlMs?: number };
      type LeasePolicy = Required<SemaphoreLeaseOptions>;
      declare function resolveLeasePolicy(options: SemaphoreLeaseOptions): LeasePolicy;

      export type DurabilitySemaphoreConfig = {
        groupLimit?: (group: string) => number | undefined;
        leases?: SemaphoreLeaseOptions;
      };

      export class SemaphoreServer {
        readonly #groupLimit: DurabilitySemaphoreConfig['groupLimit'];
        readonly #leases: LeasePolicy | undefined;

        constructor(config: DurabilitySemaphoreConfig) {
          this.#groupLimit = config.groupLimit;
          this.#leases = config.leases && resolveLeasePolicy(config.leases);
        }

        inspect() {
          return [this.#groupLimit, this.#leases];
        }
      }
    `);

    expect(failing.status).toBe(1);
    expect(failing.output).toContain(
      'Resolved field `#groupLimit` should represent absent values as `null` instead of `undefined`.'
    );
    expect(failing.output).toContain(
      'Resolved field `#leases` should represent absent values as `null` instead of `undefined`.'
    );
    expect(failing.output).toContain(
      'Private readonly field `#groupLimit` is assigned optional input `config.groupLimit`'
    );
    expect(failing.output).toContain(
      'Private readonly field `#leases` is assigned `config.leases && ...`'
    );

    const passing = lintSource(`
      export type SemaphoreLeaseOptions = { ttlMs?: number };
      type LeasePolicy = Required<SemaphoreLeaseOptions>;
      declare function resolveLeasePolicy(options: SemaphoreLeaseOptions): LeasePolicy;

      export type DurabilitySemaphoreConfig = {
        groupLimit?: (group: string) => number | undefined;
        leases?: SemaphoreLeaseOptions;
        batchDelayMs?: number;
        liveTimers?: boolean;
        prefix?: string;
      };

      export class SemaphoreServer {
        readonly #groupLimit: NonNullable<DurabilitySemaphoreConfig['groupLimit']> | null;
        readonly #leases: LeasePolicy | null;
        readonly #batchDelayMs: number;
        readonly #liveTimers: boolean;
        readonly #prefix: string;

        constructor(config: DurabilitySemaphoreConfig) {
          this.#groupLimit = config.groupLimit ?? null;
          this.#leases =
            config.leases === undefined ? null : resolveLeasePolicy(config.leases);
          this.#batchDelayMs = config.batchDelayMs ?? 0;
          this.#liveTimers = config.liveTimers ?? false;
          this.#prefix = config.prefix ?? '';
        }

        inspect() {
          return [
            this.#groupLimit,
            this.#leases,
            this.#batchDelayMs,
            this.#liveTimers,
            this.#prefix,
          ];
        }
      }
    `);

    expect(passing.status).toBe(0);
    expect(passing.output).toBe('');
  });

  it('catches resolved settings types, parameter properties, raw config fields, and optional-chain assignments', () => {
    const result = lintSource(`
      type QueueModeOptions = {
        deliver(): void;
        onDelivered?(): void;
      };

      export type OutboxConfig = QueueModeOptions & { channel?: string };

      export type QueueSettings = {
        deliver: QueueModeOptions['deliver'];
        onDelivered: QueueModeOptions['onDelivered'];
      };

      export type MachineOptions = {
        channel: string;
        inspect: (() => void) | undefined;
      };

      export type ResolvedRetention = {
        maxAgeMs?: number;
        maxBytes: number | undefined;
      };

      export type ConfiguredBindingTransform = {
        name: string;
        className?: string;
      };

      export type ClientConfig = {
        invoke(): void;
        hint?: () => string;
      };

      export class Reader {
        readonly #config: ClientConfig;
        readonly #callback: (() => void) | null;

        constructor(
          private readonly cold: object | undefined,
          config: ClientConfig
        ) {
          this.#config = config;
          this.#callback = config.hint?.bind(config);
        }

        read() {
          return [this.cold, this.#config, this.#callback];
        }
      }
    `);

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'Resolved field `QueueSettings.onDelivered`'
    );
    expect(result.output).toContain('Resolved field `MachineOptions.inspect`');
    expect(result.output).toContain(
      'Resolved field `ResolvedRetention.maxAgeMs`'
    );
    expect(result.output).toContain(
      'Resolved field `ResolvedRetention.maxBytes`'
    );
    expect(result.output).toContain(
      'Resolved field `ConfiguredBindingTransform.className`'
    );
    expect(result.output).toContain(
      'Private readonly field `#config` stores optional input type `ClientConfig` directly'
    );
    expect(result.output).toContain('Resolved field `cold`');
    expect(result.output).toContain(
      'Private readonly field `#callback` is assigned an optional chain without `?? null`'
    );
    expect(result.output).not.toContain('QueueModeOptions');
    expect(result.output).not.toContain('OutboxConfig');
  });

  it('allows public options, mutable runtime state, tri-state fields, platform APIs, and map lookups', () => {
    const result = lintSource(`
      type QueueModeOptions = {
        onDelivered?(): void;
      };

      export type PublicConfig = QueueModeOptions & {
        channel?: string;
        target?: string | null;
        retries?: { maxAttempts?: number };
      };

      export type SocketClientConfig = {
        url: string;
        timeoutMs?: number;
      };

      export type LoadedInstance = {
        snapshot: string | undefined;
      };

      export type ResolvedRetention = {
        maxAgeMs: number | null;
      };

      export class RuntimeHelper {
        readonly #config: Required<SocketClientConfig>;
        readonly #triStateTarget: string | null | undefined;
        readonly status: number | undefined;
        #inflight: Promise<void> | undefined;
        private knownAlarm: number | null | undefined;
        private readonly cache = new Map<string, number>();

        constructor(
          config: SocketClientConfig,
          target: string | null | undefined,
          status: number | undefined
        ) {
          this.#config = {
            url: config.url,
            timeoutMs: config.timeoutMs ?? 5_000,
          };
          this.#triStateTarget = target;
          this.status = status;
          this.#inflight = undefined;
          this.knownAlarm = undefined;
        }

        alarm(info?: { isRetry: boolean }): number | undefined {
          void info;
          void this.#config;
          void this.#triStateTarget;
          void this.#inflight;
          void this.knownAlarm;

          return this.cache.get('next');
        }
      }
    `);

    expect(result.status).toBe(0);
    expect(result.output).toBe('');
  });

  it('loads through root .oxlintrc.json when oxlint runs from a package directory', () => {
    const directory = mkdtempSync(join(tmpdir(), 'durability-pkg-lint-'));
    const targetPath = join(directory, 'regression.ts');

    writeFileSync(
      targetPath,
      `export class Regression {
  readonly #leases: number | undefined;

  constructor(value: number | undefined) {
    this.#leases = value === undefined ? undefined : value;
  }

  read() {
    return this.#leases;
  }
}
`
    );

    try {
      const result = spawnSync(oxlintPath, ['--format', 'unix', targetPath], {
        cwd: join(repoRoot, 'packages/durability'),
        encoding: 'utf8',
      });

      const output = `${result.stdout}${result.stderr}`;

      expect(result.status).toBe(1);
      expect(output).toContain('[Error/repo(no-undefined-resolved-config)]');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
