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
        'repo/no-undefined': 'error',
        'repo/no-undefined-suppression': 'error',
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

describe('repo/no-undefined', () => {
  it('catches semaphore lease regressions and accepts null-normalized config', () => {
    const failing = lintSource(`
      export type SemaphoreLeaseOptions = { ttlMs?: number };
      type LeasePolicy = Required<SemaphoreLeaseOptions>;
      declare function resolveLeasePolicy(options: SemaphoreLeaseOptions): LeasePolicy;

      export type DurabilitySemaphoreConfig = {
        leases?: SemaphoreLeaseOptions;
      };

      export class SemaphoreServer {
        readonly #leases: LeasePolicy | undefined;

        constructor(config: DurabilitySemaphoreConfig) {
          this.#leases = config.leases && resolveLeasePolicy(config.leases);
        }

        read() {
          return this.#leases;
        }
      }
    `);

    expect(failing.status).toBe(1);
    expect(failing.output).toContain('Resolved field `#leases`');
    expect(failing.output).toContain('`config.leases && ...`');

    const passing = lintSource(`
      export type SemaphoreLeaseOptions = { ttlMs?: number };
      type LeasePolicy = Required<SemaphoreLeaseOptions>;
      declare function resolveLeasePolicy(options: SemaphoreLeaseOptions): LeasePolicy;

      export type DurabilitySemaphoreConfig = {
        leases?: SemaphoreLeaseOptions;
        batchDelayMs?: number;
        liveTimers?: boolean;
      };

      export class SemaphoreServer {
        readonly #leases: LeasePolicy | null;
        readonly #batchDelayMs: number;
        readonly #liveTimers: boolean;

        constructor(config: DurabilitySemaphoreConfig) {
          this.#leases =
            config.leases === undefined ? null : resolveLeasePolicy(config.leases);
          this.#batchDelayMs = config.batchDelayMs ?? 0;
          this.#liveTimers = config.liveTimers ?? false;
        }

        read() {
          return [this.#leases, this.#batchDelayMs, this.#liveTimers];
        }
      }
    `);

    expect(passing.status).toBe(0);
    expect(passing.output).toBe('');
  });

  it('catches optional resolved settings, parameter properties, unnormalized assignments, and undocumented tri-state', () => {
    const result = lintSource(`
      export type ResolvedRetention = {
        maxAgeMs?: number;
        maxBytes: number | undefined;
      };

      export type MachineOptions = {
        channel: string;
        inspect: (() => void) | undefined;
      };

      export class Reader {
        readonly #triState: number | null | undefined;
        readonly #callback: (() => void) | null;

        constructor(
          private readonly cold: object | undefined,
          options: { hint?: () => string; target?: number | null }
        ) {
          this.#triState = options.target === undefined ? undefined : options.target;
          this.#callback = options.hint?.bind(options);
        }

        read() {
          return [this.cold, this.#triState, this.#callback];
        }
      }
    `);

    expect(result.status).toBe(1);
    expect(result.output).toContain(
      'Resolved field `ResolvedRetention.maxAgeMs`'
    );
    expect(result.output).toContain(
      'Resolved field `ResolvedRetention.maxBytes`'
    );
    expect(result.output).toContain('Resolved field `MachineOptions.inspect`');
    expect(result.output).toContain('Resolved field `cold`');
    expect(result.output).toContain('Resolved field `#triState`');
    expect(result.output).toContain(
      'a conditional branch returning `undefined`'
    );
    expect(result.output).toContain('an optional chain without `?? null`');
  });

  it('requires single-line, rule-specific, justified suppressions for tri-state exceptions', () => {
    const documented = lintSource(`
      export class TriState {
        // oxlint-disable-next-line repo/no-undefined -- undefined means latest; null means revert all
        readonly #target: string | null | undefined;

        constructor(target: string | null | undefined) {
          this.#target = target;
        }

        read() {
          return this.#target;
        }
      }
    `);

    expect(documented.status).toBe(0);
    expect(documented.output).toBe('');

    const missingReason = lintSource(`
      export class MissingReason {
        // oxlint-disable-next-line repo/no-undefined
        readonly #target: string | null | undefined;
        constructor(target: string | null | undefined) {
          this.#target = target;
        }
        read() {
          return this.#target;
        }
      }
    `);

    expect(missingReason.status).toBe(1);
    expect(missingReason.output).toContain(
      'non-empty justification after `--`'
    );

    const emptyReason = lintSource(`
      export class EmptyReason {
        // oxlint-disable-next-line repo/no-undefined --
        readonly #target: string | null | undefined;
        constructor(target: string | null | undefined) {
          this.#target = target;
        }
        read() {
          return this.#target;
        }
      }
    `);

    expect(emptyReason.status).toBe(1);
    expect(emptyReason.output).toContain('non-empty justification after `--`');

    const fileWide = lintSource(`
      /* oxlint-disable repo/no-undefined -- blanket */
      export class FileWide {
        readonly #target: string | undefined;
        constructor(target: string | undefined) {
          this.#target = target;
        }
        read() {
          return this.#target;
        }
      }
    `);

    expect(fileWide.status).toBe(1);
    expect(fileWide.output).toContain(
      'may only be suppressed on a single line'
    );

    const blanket = lintSource(`
      /* oxlint-disable */
      export class Blanket {
        readonly #target: string | undefined;
        constructor(target: string | undefined) {
          this.#target = target;
        }
        read() {
          return this.#target;
        }
      }
    `);

    expect(blanket.status).toBe(1);
    expect(blanket.output).toContain('Blanket disable directives');
  });

  it('allows public options, mutable runtime state, public readonly fields, and map lookups', () => {
    const result = lintSource(`
      export type PublicConfig = {
        channel?: string;
        target?: string | null;
      };

      export class RuntimeHelper {
        readonly status: number | undefined;
        #inflight: Promise<void> | undefined;
        private readonly cache = new Map<string, number>();

        constructor(status: number | undefined) {
          this.status = status;
          this.#inflight = undefined;
        }

        alarm(info?: { isRetry: boolean }): number | undefined {
          void info;
          void this.#inflight;

          return this.cache.get('next');
        }
      }
    `);

    expect(result.status).toBe(0);
    expect(result.output).toBe('');
  });

  it('loads from root .oxlintrc.json when oxlint runs from a package directory', () => {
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
      expect(output).toContain('[Error/repo(no-undefined)]');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
