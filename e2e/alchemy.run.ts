import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Alchemy from 'alchemy';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import { fixtures } from './fixtures.ts';

type Probe = {
  url: string | undefined;
  token: Redacted.Redacted<string>;
};

export default Alchemy.Stack(
  'DurabilityE2E',
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const fixture = fixtures.get(process.env.E2E_FIXTURE ?? '');

    if (
      !fixture ||
      stage !== process.env.E2E_STAGE ||
      !/^e2e-[a-f0-9]{32}$/.test(stage)
    ) {
      throw new Error('Use pnpm e2e');
    }

    const credentials = yield* Cloudflare.CloudflareEnvironment.current;

    if (credentials.accountId !== process.env.CLOUDFLARE_ACCOUNT_ID) {
      throw new Error('Deployment account mismatch');
    }

    const token = yield* Alchemy.makeRandom('Token');

    const worker = yield* Cloudflare.Worker('Example', {
      name: `durability-${stage}`,
      main: fixture.main,
      compatibility: { date: '2026-07-07' },
      workersDev: { enabled: true, previewsEnabled: false },
      limits: { cpuMs: 50 },
      env: {
        RUN_TOKEN: token,
        JOBS: Cloudflare.DurableObject('JOBS', {
          className: 'Jobs',
          storage: 'sqlite',
        }),
      },
    });

    const verify = Alchemy.Action('Verify', ({ url, token: secret }: Probe) =>
      Effect.tryPromise(async () => {
        if (
          !url ||
          !new RegExp(
            `^https://durability-${stage}\\.[a-z0-9-]+\\.workers\\.dev/?$`
          ).test(url)
        ) {
          throw new Error('Unexpected Worker URL');
        }

        await fixture.check(url, Redacted.value(secret));

        return true;
      })
    );

    return { passed: yield* verify({ url: worker.url, token }) };
  })
);
