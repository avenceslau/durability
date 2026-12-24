import assert from 'node:assert/strict';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import sharp from 'sharp';

const output = fileURLToPath(new URL('../dist/', import.meta.url));

const origin = 'https://durability.build';

const routes = (await readdir(output, { recursive: true }))
  .filter((file) => file === 'index.html' || file.endsWith('/index.html'))
  .map((file) => file.replace(/(?:^|\/)index\.html$/u, ''));

const primitives = [
  'operations',
  'alarms',
  'scheduler',
  'fanout',
  'log',
  'routing',
  'socket',
  'client',
  'outbox',
  'schedule',
  'machine',
  'tracker',
  'topology',
  'semaphore',
  'semaphore-queue',
];

for (const route of routes) {
  test(`renders /${route}`, async () => {
    const html = await readFile(resolve(output, route, 'index.html'), 'utf8');
    assert.match(html, /<title>/u);
    assert.match(html, /Durability/u);
    assert.match(html, /<main/u);
  });

  test(`/${route} links its own social card on durability.build`, async () => {
    const url = route ? `${origin}/${route}/` : `${origin}/`;
    const image = `og/${route || 'index'}.png`;

    const [html, metadata] = await Promise.all([
      readFile(resolve(output, route, 'index.html'), 'utf8'),
      sharp(resolve(output, image)).metadata(),
    ]);

    assert.ok(html.includes(`rel="canonical" href="${url}"`));
    assert.ok(html.includes(`property="og:url" content="${url}"`));
    assert.ok(
      html.includes(`property="og:image" content="${origin}/${image}"`)
    );
    assert.ok(
      html.includes(`name="twitter:image" content="${origin}/${image}"`)
    );
    assert.match(html, /name="twitter:card" content="summary_large_image"/u);

    const alts = [
      ...html.matchAll(/="(?:og|twitter):image:alt" content="([^"]+)"/gu),
    ].map(([, alt]) => alt);

    assert.equal(alts.length, 2);
    assert.equal(alts[0], alts[1]);
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 1200);
    assert.equal(metadata.height, 630);
  });
}

test('includes the search index and a real 404 page', async () => {
  await access(resolve(output, 'pagefind/pagefind.js'));
  const html = await readFile(resolve(output, '404.html'), 'utf8');
  assert.match(html, /404/u);
});

async function readLinkTarget(file: string) {
  const info = await stat(file);

  return readFile(
    info.isDirectory() ? resolve(file, 'index.html') : file,
    'utf8'
  );
}

test('internal page links and anchors resolve in the built site', async () => {
  const targets = new Map<string, Promise<string>>();

  await Promise.all(
    routes.map(async (route) => {
      const html = await readFile(resolve(output, route, 'index.html'), 'utf8');

      const page = new URL(route ? `/${route}/` : '/', origin);

      await Promise.all(
        [...html.matchAll(/href="([^"\s]+)"/gu)].map(async (match) => {
          const href = match[1];
          const target = new URL(href, page);

          if (target.origin !== origin) {
            return;
          }

          const path = decodeURIComponent(target.pathname).replace(/^\//u, '');

          if (path.startsWith('_astro/') || path.startsWith('pagefind/')) {
            return;
          }

          const file =
            path.endsWith('/') || path === ''
              ? resolve(output, path, 'index.html')
              : resolve(output, path);

          let contents = targets.get(file);

          if (!contents) {
            contents = readLinkTarget(file);
            targets.set(file, contents);
          }

          const body = await contents;

          if (target.hash) {
            const id = decodeURIComponent(target.hash.slice(1));
            assert.ok(
              body.includes(`id="${id}"`),
              `/${route}: ${href} has no matching anchor`
            );
          }
        })
      );
    })
  );
});

for (const file of ['worker.ts', 'wrangler.jsonc']) {
  test(`the quickstart includes the complete ${file}`, async () => {
    const [guide, source] = await Promise.all([
      readFile(resolve(output, 'getting-started/index.md'), 'utf8'),
      readFile(
        new URL(`../../examples/getting-started/${file}`, import.meta.url),
        'utf8'
      ),
    ]);

    assert.ok(
      guide.includes(source.trim()),
      `Quickstart is out of sync with ${file}`
    );
  });
}

test('the sitemap uses the docs domain', async () => {
  const sitemap = await readFile(resolve(output, 'sitemap-0.xml'), 'utf8');
  assert.match(sitemap, /https:\/\/durability\.build\/getting-started\//u);
  assert.doesNotMatch(sitemap, /https:\/\/(?:durability\.)?shirei\.dev\//u);
});

function assertLeadingSections(guide: string, page: string) {
  const whenIndex = guide.search(/^## When should you use it\?$/mu);
  const exampleIndex = guide.search(/^## Example$/mu);
  const whyIndex = guide.search(/^## Why does it exist\?$/mu);

  assert.ok(whenIndex >= 0, `${page}: missing When section`);
  assert.ok(exampleIndex > whenIndex, `${page}: Example must follow When`);
  assert.ok(whyIndex > exampleIndex, `${page}: Why must follow Example`);
}

for (const primitive of primitives) {
  test(`${primitive} guide leads with When/Example/Why and links its internals`, async () => {
    const guide = await readFile(
      new URL(
        `../src/content/docs/primitives/${primitive}.mdx`,
        import.meta.url
      ),
      'utf8'
    );

    assertLeadingSections(guide, `primitives/${primitive}`);
    assert.doesNotMatch(guide, /<ArchitectureWalkthrough/u);
    assert.match(guide, new RegExp(`/internals/${primitive}/`, 'u'));
    assert.ok(routes.includes(`primitives/${primitive}`));
  });

  test(`${primitive} internals page has its walkthrough and links back`, async () => {
    const internals = await readFile(
      new URL(
        `../src/content/docs/internals/${primitive}.mdx`,
        import.meta.url
      ),
      'utf8'
    );

    assert.match(internals, /^## How it uses your Durable Object$/mu);
    assert.match(
      internals,
      new RegExp(`<ArchitectureWalkthrough example="${primitive}">`, 'u')
    );
    assert.match(internals, /^## Behind the scenes$/mu);
    assert.match(internals, /packages\/durability\/src\//u);
    assert.match(internals, new RegExp(`/primitives/${primitive}/`, 'u'));
    assert.ok(routes.includes(`internals/${primitive}`));
  });
}

test('internals section overview route is built', () => {
  assert.ok(routes.includes('internals'));
});

test('integrations section overview route is built', () => {
  assert.ok(routes.includes('integrations'));
});

for (const [page, references] of [
  ['integrations/tanstack-db', ['tanstack-db']],
  ['integrations/vite', ['transforms']],
  ['transforms', ['transforms']],
  ['storage', ['migrations', 'storage']],
  ['lint', ['lint']],
] as const) {
  test(`${page} guide leads with When/Example/Why and links its reference`, async () => {
    const guide = await readFile(
      new URL(`../src/content/docs/${page}.md`, import.meta.url),
      'utf8'
    );

    assertLeadingSections(guide, page);

    for (const reference of references) {
      assert.match(guide, new RegExp(`/reference/${reference}/`, 'u'));
      assert.ok(routes.includes(`reference/${reference}`));
    }

    assert.ok(routes.includes(page));
  });
}

test('Tenet overview links to each guide built under /tenet/', async () => {
  const overview = await readFile(
    new URL('../src/content/docs/tenet/index.md', import.meta.url),
    'utf8'
  );

  assertLeadingSections(overview, 'tenet');
  assert.match(overview, /^---\r?\ntitle: Tenet\r?\n/u);
  assert.match(overview, /npx tenet check origin\/main/u);
  assert.ok(routes.includes('tenet'));
  assert.ok(!routes.includes('tenet/development'));

  for (const guide of [
    'migrations',
    'comparisons',
    'workspaces',
    'caller-detection',
    'type-checking',
    'editors',
  ]) {
    const route = `tenet/${guide}`;
    assert.ok(overview.includes(`](/${route}/)`), `Missing link to /${route}/`);
    assert.ok(routes.includes(route), `Missing route /${route}/`);
  }
});

test('every diagram is an interactive walkthrough, not Mermaid', async () => {
  const content = new URL('../src/content/', import.meta.url);

  const files = (await readdir(content, { recursive: true })).filter((file) =>
    /\.mdx?$/u.test(file)
  );

  await Promise.all(
    files.map(async (file) => {
      const source = await readFile(new URL(file, content), 'utf8');
      assert.doesNotMatch(source, /```mermaid/u, file);
    })
  );
});

test('primitives are no longer bundled into a monolithic reference page', async () => {
  assert.ok(!routes.includes('reference/durability'));
});

test('Nimbus publishes readable walkthrough fallbacks for agents', async () => {
  await access(resolve(output, 'llms.txt'));
  await access(resolve(output, '.well-known/ard.json'));
  await Promise.all(
    [
      'compositions/recurring-billing',
      'compositions/email-delivery',
      'compositions/job-dashboard',
      'compositions/account-concurrency',
      'compositions/event-stream',
      ...primitives.map((primitive) => `internals/${primitive}`),
    ].map(async (slug) => {
      const markdown = await readFile(
        resolve(output, `${slug}/index.md`),
        'utf8'
      );

      assert.match(
        markdown,
        /full-screen explorer with the complete source files/u
      );
      assert.doesNotMatch(markdown, /<ArchitectureWalkthrough/u);
    })
  );
});

test('ordinary page edit links point to the actual source once', async () => {
  const html = await readFile(
    resolve(output, 'getting-started/index.html'),
    'utf8'
  );

  assert.match(
    html,
    /edit\/main\/docs\/src\/content\/docs\/getting-started\.md/u
  );
  assert.doesNotMatch(html, /docs\/src\/content\/docs\/src\/content/u);
});

test('companion package references still point to their source READMEs', async () => {
  const html = await readFile(
    resolve(output, 'reference/transforms/index.html'),
    'utf8'
  );

  assert.match(html, /edit\/main\/packages\/transforms\/README\.md/u);
});
