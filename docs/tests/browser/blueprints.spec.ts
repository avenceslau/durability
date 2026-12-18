import { readdirSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';

const primitives = readdirSync('src/content/docs/primitives').map((file) =>
  file.replace(/\.mdx?$/u, '')
);

const topics = [...primitives, 'tiered-cache'];

async function expectAutoplayPaused(page: Page) {
  await expect(
    page.getByRole('button', { name: /Autoplay:/u })
  ).toHaveAttribute('aria-pressed', 'false');
}

const resetName = 'Reset diagram to its idle state';

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', (route) => {
    if (!route.request().url().startsWith(`${baseURL}/`)) {
      return route.abort();
    }

    return route.continue();
  });
});

test('home links every guide and a separate transforms bonus without loading a drawing', async ({
  page,
}) => {
  const loads: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/blueprints/')) {
      loads.push(request.url());
    }
  });
  await page.goto('/');
  const links = page.locator('.docs-content a[href^="/blueprints/"]');

  const paths = await links.evaluateAll((items) =>
    items.map((item) => item.getAttribute('href'))
  );

  expect(paths.sort()).toEqual(
    topics.map((slug) => `/blueprints/${slug}/`).sort()
  );
  await expect(page.locator('iframe')).toHaveCount(0);
  const operationsLink = page.getByRole('link', { name: /01 Operations/u });
  await operationsLink.focus();
  expect(loads).toEqual([]);
  await operationsLink.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Interactive blueprints' });
  const frame = dialog.frameLocator('iframe');
  await expect(frame.locator('#op-big-svg')).toBeVisible();
  await frame
    .getByRole('button', { name: /Crash Step 2/u })
    .press('ArrowRight');
  await expect(frame.locator('h1')).toContainText('DurabilityAlarms');
  await expect(dialog.getByRole('link')).toHaveAttribute(
    'href',
    /\/blueprints\/alarms\/$/u
  );
  await expect(frame.getByRole('button', { name: resetName })).toBeVisible();
  await frame
    .getByRole('button', { name: /Switch to .*mode/u })
    .press('Escape');
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(operationsLink).toBeFocused();
});

for (const slug of topics) {
  test(`${slug} renders locally, runs a scenario and resets on mobile`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/blueprints/${slug}/`);
    const svg = page.locator('.plate > svg');
    await expect(svg).toBeVisible();
    await expectAutoplayPaused(page);
    await page.keyboard.press('i');
    await expect(
      page.getByRole('button', { name: 'Switch to Paper mode' })
    ).toHaveAttribute('aria-pressed', 'true');

    const firstScenarioButton = page
      .getByRole('group', { name: 'Scenarios' })
      .getByRole('button')
      .first();

    const before = await svg.innerHTML();
    await firstScenarioButton.press('Enter');
    await expect(firstScenarioButton).toHaveAttribute('aria-current', 'true');
    await expect.poll(() => svg.innerHTML()).not.toEqual(before);

    await page.getByRole('button', { name: resetName }).click();
    await expect(firstScenarioButton).not.toHaveAttribute(
      'aria-current',
      'true'
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth)
    ).toBeLessThanOrEqual(375);
    const expand = page.getByRole('button', { name: /Tap to expand/u });
    await expand.click();

    const close = page.getByRole('button', {
      name: 'Close full-screen diagram',
    });

    await expect(close).toHaveAttribute('aria-pressed', 'true');
    await close.click();
    await expect(expand).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test.describe('striking clock', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/blueprints/alarms/');
  });

  test.describe('reduced motion', () => {
    test.use({ reducedMotion: 'reduce' });

    test('moving renew changes the shared alarm and each success removes only its own row', async ({
      page,
    }) => {
      const wake = page.locator('[data-wake]');
      const next = page.locator('[data-source]');
      const run = page.getByRole('button', { name: 'Run next' });
      const move = page.getByRole('button', { name: 'Move renew' });
      const pins = page.locator('.pin:visible');
      const handlers = page.locator('[data-handler]:visible');
      await expect(handlers).toHaveText([
        'renew() waiting',
        'sweep() waiting',
        'expire() waiting',
      ]);
      await expect(pins).toHaveCount(3);
      await expect(wake).toHaveText('09:00');
      await page
        .getByRole('button', { name: 'Reposition the renewal pin' })
        .press('Enter');
      await expect(wake).toHaveText('12:00');
      await expect(next).toHaveText('NEXT · sweep');
      await expect(pins).toHaveCount(3);
      await expect(page.locator('[data-name="renew"] [data-time]')).toHaveText(
        '18:00'
      );
      await expect(page.locator('[data-key="renew"]')).toHaveText('KEY K2');
      await move.click();
      await expect(wake).toHaveText('09:00');
      await expect(page.locator('[data-key="renew"]')).toHaveText('KEY K3');
      await move.click();

      await page
        .getByRole('button', { name: 'Advance to the next pin' })
        .press('Enter');
      await expect(wake).toHaveText('15:00');
      await expect(handlers).toHaveText([
        'renew() waiting',
        'sweep() done',
        'expire() waiting',
      ]);
      await expect(pins).toHaveCount(3);
      await expect(page.locator('.idle .pin')).toHaveCount(1);
      await expect(page.locator('[data-name="sweep"] [data-time]')).toHaveText(
        'IDLE'
      );
      await run.click();
      await expect(wake).toHaveText('18:00');
      await expect(next).toHaveText('NEXT · renew');
      await expect(pins).toHaveCount(3);
      await expect(page.locator('.idle .pin')).toHaveCount(2);
      await run.click();
      await expect(wake).toHaveText('OFF');
      await expect(pins).toHaveCount(3);
      await expect(page.locator('.idle .pin')).toHaveCount(3);
      await expect(handlers).toHaveText([
        'renew() done',
        'sweep() done',
        'expire() done',
      ]);
      await expect(run).toBeDisabled();
    });

    test('autoplay carries the same reminders, clock and keys through midnight', async ({
      page,
    }) => {
      const now = page.locator('[data-now]');
      const keys = page.locator('[data-key]');
      const wake = page.locator('[data-wake]');
      const toggle = page.getByRole('button', { name: /Autoplay:/u });
      await toggle.click();
      await expect(keys).toHaveText(['KEY K2', 'KEY S1', 'KEY E1']);
      await expect(now).toHaveText('DAY 1 · 12:00');
      await expect(keys).toHaveText(['KEY K2', '—', 'KEY E1']);
      await expect(now).toHaveText('DAY 1 · 15:00');
      await expect(keys).toHaveText(['KEY K2', '—', '—']);
      await expect(wake).toHaveText('18:00');
      await expect(now).toHaveText('DAY 1 · 18:00');
      await expect(page.locator('[data-result]')).toHaveText(
        'K2 ≠ K3 · replacement kept'
      );
      await expect(wake).toHaveText('20:00');
      await expect(now).toHaveText('DAY 1 · 20:00');
      await expect(page.getByRole('status')).toContainText(
        'The retry reused K3'
      );
      await expect(wake).toHaveText('00:00');
      await toggle.click();
      await expect(now).toHaveText('DAY 1 · 20:00');
      await expect(keys).toHaveText(['KEY K5', 'KEY S3', 'KEY E2']);
      await page.getByRole('button', { name: 'Run next' }).click();
      await expect(now).toHaveText('DAY 2 · 00:00');
      await expect(wake).toHaveText('03:00');
    });
  });

  test('rescheduling the same pin in either direction turns it counterclockwise', async ({
    page,
  }) => {
    await page.getByRole('button', { name: resetName }).click();
    const marker = page.locator('[data-name="renew"] .marker');
    const move = page.getByRole('button', { name: 'Move renew' });

    await expect(marker).toHaveCSS('--angle', '30deg');
    await move.click();
    await expect(marker).toHaveCSS('--angle', '-60deg');
    await move.click();
    await expect(marker).toHaveCSS('--angle', '-330deg');
  });

  test('a selection during a wake runs next without replacing the ongoing handlers', async ({
    page,
  }) => {
    await expect(page.locator('[data-now]')).toHaveText('DAY 1 · 12:00');
    await expect(page.locator('.next [data-time]')).toHaveText([
      '15:00',
      '15:00',
    ]);
    await page.getByRole('button', { name: 'Replace while running' }).click();
    await expect(page.locator('[data-result]')).toContainText(
      'replacement kept'
    );
    await expect(page.locator('[data-now]')).toHaveText('DAY 1 · 18:00');
    await expect(page.locator('[data-key]')).toHaveText(['KEY K3', '—', '—']);
    await expectAutoplayPaused(page);
  });

  test('a finishing alarm cannot remove its replacement', async ({ page }) => {
    await page.getByRole('button', { name: 'Replace while running' }).click();
    await expect(page.locator('[data-key="renew"]')).toHaveText('KEY K2');
    await expect(page.locator('[data-handler="renew"]')).toHaveText(
      'renew() running · K1'
    );
    await expect(page.locator('[data-result]')).toHaveText(
      'K1 ≠ K2 · replacement kept'
    );
    await expect(page.locator('[data-name="renew"] [data-time]')).toHaveText(
      '18:00'
    );
    await expect(page.locator('[data-wake]')).toHaveText('12:00');
  });

  test('eviction drops the handler but preserves the alarm key for retry', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Evict and retry' }).click();
    const handler = page.locator('[data-handler="renew"]');
    await expect(handler).toHaveText('renew() evicted');
    await expect(page.locator('[data-key="renew"]')).toHaveText('KEY K1');
    await expect(handler).toHaveText('renew() retrying · K1');
    await expect(page.locator('[data-wake]')).toHaveText('12:00');
    await expect(page.locator('[data-name="renew"] [data-time]')).toHaveText(
      'IDLE'
    );
  });

  test('one bell strike runs two due handlers and releases each pin independently', async ({
    page,
  }) => {
    const diagram = page.locator('.plate > svg');
    await diagram.evaluate((svg) => {
      svg.addEventListener('animationstart', (event) => {
        if (event.target === svg.querySelector('.hammer')) {
          svg.setAttribute(
            'data-strikes',
            String(Number(svg.getAttribute('data-strikes')) + 1)
          );
        }
      });
    });

    await page.getByRole('button', { name: 'Two pins, one wake' }).click();
    await expect(diagram.locator('.next [data-time]')).toHaveText([
      '09:00',
      '09:00',
    ]);
    await expect(diagram.locator('[data-handler]:visible')).toHaveText([
      'renew() running · K1',
      'sweep() waiting',
      'expire() running · E2',
    ]);
    await expect(diagram.locator('[data-name="renew"] [data-time]')).toHaveText(
      'IDLE'
    );
    await expect(
      diagram.locator('[data-name="expire"] [data-time]')
    ).toHaveText('09:00');
    await expect(diagram.locator('[data-wake]')).toHaveText('12:00');
    await expect(diagram.locator('[data-source]')).toHaveText('NEXT · sweep');
    await expect(
      diagram.locator('[data-name="expire"] [data-time]')
    ).toHaveText('IDLE');
    await expect(diagram.locator('[data-handler]:visible')).toHaveText([
      'renew() done',
      'sweep() waiting',
      'expire() done',
    ]);
    await expect(diagram.locator('[data-key]')).toHaveText([
      '—',
      'KEY S1',
      '—',
    ]);
    await expect(diagram).toHaveAttribute('data-strikes', '1');
  });
});

for (const [slug, scenario, outcome] of [
  ['client', 'History trimmed', 'APP LOADS SNAPSHOT'],
  ['schedule', 'Lose acknowledgement', 'RETRY OUTCOME ONLY'],
  ['tracker', 'Replace an alarm', 'NOT_FOUND'],
  ['semaphore-queue', 'Recover a release', 'RELEASE · SYNC'],
] as const) {
  test(`${slug} shows the outcome of ${scenario}`, async ({ page }) => {
    await page.goto(`/blueprints/${slug}/`);
    await page.getByRole('button', { name: scenario }).click();
    await expect(page.locator('[data-state]').last()).toHaveText(outcome);
    await expectAutoplayPaused(page);
  });
}

test('links work without JavaScript and in Markdown', async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
  await page.goto('/');
  await page.getByRole('link', { name: /12 Socket client/u }).click();
  await expect(page.locator('.plate > svg')).toBeVisible();
  await expect(
    page.locator('noscript strong').filter({ hasText: 'History trimmed' })
  ).toBeVisible();
  const markdown = await (await page.request.get('/index.md')).text();

  for (const topic of topics) {
    expect(markdown).toContain(`/blueprints/${topic}/`);
  }

  await page.close();
});
