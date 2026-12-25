import { expect, type Page, test } from '@playwright/test';
import { blueprints } from '../../src/blueprints/catalog';

const topics = blueprints.map(({ slug }) => slug);

async function expectAutoplayPaused(page: Page) {
  await expect(page.locator('[data-autoplay-toggle]')).toHaveAttribute(
    'aria-pressed',
    'false'
  );
}

async function seek(page: Page, milliseconds: number) {
  await page.getByRole('slider').evaluate((slider, position) => {
    if (!(slider instanceof HTMLInputElement)) {
      throw new Error('Expected the timeline slider');
    }

    slider.value = String(position);
    slider.dispatchEvent(new Event('input'));
  }, milliseconds);
}

const resetName = 'Reset diagram to its idle state';

test.describe('hydraulic operations', () => {
  test.use({ reducedMotion: 'reduce' });

  test('each saved step sets a bypass that survives eviction until commit', async ({
    page,
  }) => {
    await page.goto('/blueprints/operations/');
    const steps = page.getByRole('navigation', { name: 'Jump to step' });
    const outages = steps.getByRole('button', { name: /Power loss/u });
    await outages.first().click();
    await expect(page.locator('#bars')).toHaveText('0 BAR');
    await expect(page.locator('#quoteValue')).toHaveText('$8');
    await expect(page.locator('#quoteState')).toHaveText('↓ SKIP');
    await expect(page.locator('#bookingValue')).toHaveText('EMPTY');
    await expect(page.locator('#bookingState')).toHaveText('→ RUN');

    await outages.last().click();
    await expect(page.locator('#bookingValue')).toHaveText('#72');
    await expect(page.locator('#bookingState')).toHaveText('↓ SKIP');
    await expect(page.locator('#result')).toContainText('PENDING');

    await steps.getByRole('button', { name: /Reuse #72/u }).click();
    await expect(page.locator('#attempt')).toHaveText('TRY 03');
    await expect(page.locator('#quoteDigits')).toHaveAttribute(
      'transform',
      'translate(0 -21)'
    );
    await expect(page.locator('#bookingDigits')).toHaveAttribute(
      'transform',
      'translate(0 -42)'
    );

    await steps.getByRole('button', { name: /Commit/u }).click();
    await expect(page.locator('#quoteValue')).toHaveText('EMPTY');
    await expect(page.locator('#bookingValue')).toHaveText('EMPTY');
    await expect(page.locator('#quoteState')).toHaveText('→ RUN');
    await expect(page.locator('#bookingState')).toHaveText('→ RUN');
    await expect(page.locator('#result')).toHaveText('#42 · $8 · #72');
  });

  test('flow reaches pickup through the quote memo on the first attempt', async ({
    page,
  }) => {
    await page.goto('/blueprints/operations/');
    await seek(page, 9800);
    await expect(page.locator('#elapsed')).toHaveText('09.80');

    const flow = await page
      .locator('#memoization [data-pipe]')
      .evaluateAll((pipes) =>
        Object.fromEntries(
          pipes.map((pipe) => {
            const path = pipe.querySelector<SVGPathElement>('.oil')!;

            return [
              pipe.id,
              parseFloat(path.style.strokeDasharray) / path.getTotalLength(),
            ];
          })
        )
      );

    expect(flow.transfer).toBe(0);
    expect(flow.bypassIn).toBeCloseTo(1);
    expect(flow.bypassOut).toBeCloseTo(1);
    expect(flow.feed).toBeGreaterThan(0);
  });

  test('concurrent calls commit independently when only invoicing retries', async ({
    page,
  }) => {
    await page.goto('/blueprints/operations/?parallel');
    const steps = page.getByRole('navigation', { name: 'Jump to step' });
    const phases = page.locator('[data-phase]');
    await steps.getByRole('button', { name: /Overlap/u }).click();
    await expect(phases).toHaveText(['TRY 01', 'TRY 01', 'TRY 01']);
    await steps.getByRole('button', { name: /Failure/u }).click();
    await expect(phases).toHaveText(['TRY 01', 'BACKOFF', 'TRY 01']);
    await expect(page.locator('#job43 [data-amount]')).toHaveText(['$64', '—']);

    await steps.getByRole('button', { name: /Retry/u }).click();
    await expect(phases).toHaveText(['COMPLETE', 'TRY 02', 'TRY 01']);
    await expect(page.locator('#job43 [data-amount]')).toHaveText(['$64', '—']);
    await expect(page.locator('#job43 [data-runs]')).toHaveText(['01', '02']);
    await steps.getByRole('button', { name: /Results/u }).click();
    await expect(page.locator('[data-result]')).toHaveText([
      'Pickup #72',
      'Invoice I-43',
      'Sent E-44',
    ]);
    await expect(page.locator('[data-amount]')).toHaveText([
      '—',
      '—',
      '—',
      '—',
      '—',
      '—',
    ]);

    await page.getByRole('button', { name: 'Memoization' }).click();
    await expect(page.locator('#memoization')).toBeVisible();
    await expect(page.getByRole('slider')).toHaveValue('0');
  });
});

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', (route) => {
    if (!route.request().url().startsWith(`${baseURL}/`)) {
      return route.abort();
    }

    return route.continue();
  });
});

test('home lists the blueprints in navigation order without loading a drawing', async ({
  page,
}) => {
  const loads: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/blueprints/')) {
      loads.push(request.url());
    }
  });
  await page.goto('/');

  const brand = page.getByRole('banner').getByRole('link', {
    name: 'Durability',
    exact: true,
  });

  await expect(brand.locator('img')).toHaveAttribute('src', '/favicon.svg');
  await expect(brand).toHaveText('urability');
  const links = page.locator('.docs-content a[href^="/blueprints/"]');

  const paths = await links.evaluateAll((items) =>
    items.map((item) => item.getAttribute('href'))
  );

  expect(paths).toEqual(topics.map((slug) => `/blueprints/${slug}/`));
  await expect(page.locator('iframe')).toHaveCount(0);
  const operationsLink = page.getByRole('link', { name: /01 Operations/u });
  await operationsLink.focus();
  expect(loads).toEqual([]);
  await operationsLink.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Interactive blueprints' });
  const frame = dialog.frameLocator('iframe');
  await expect(frame.locator('#op-big-svg')).toBeVisible();
  await expect(frame.locator('[data-plate-expand]')).toBeAttached();
  const concurrent = frame.getByRole('button', { name: 'Concurrent jobs' });
  await concurrent.click();
  await expect(frame.locator('#concurrent')).toBeVisible();
  await expect(dialog.getByRole('link')).toHaveAttribute(
    'href',
    /\/blueprints\/operations\/\?parallel=1$/u
  );
  await concurrent.press('ArrowRight');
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
    await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
      'href',
      '/favicon.svg'
    );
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

    const hasTimeline = await page.locator('[data-timeline]').count();
    const before = await svg.innerHTML();
    await firstScenarioButton.press('Enter');

    if (hasTimeline) {
      await expect(page.locator('#play')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
    } else {
      await expect(firstScenarioButton).toHaveAttribute('aria-current', 'true');
    }

    await expect.poll(() => svg.innerHTML()).not.toEqual(before);

    await page.getByRole('button', { name: resetName }).click();
    await expectAutoplayPaused(page);

    if (hasTimeline) {
      await expect(page.getByRole('slider')).toHaveValue('0');
    } else {
      await expect(firstScenarioButton).not.toHaveAttribute(
        'aria-current',
        'true'
      );
    }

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

test.describe('routing platter', () => {
  test.use({ reducedMotion: 'reduce' });

  test('the widened platter routes new batches without moving old writes', async ({
    page,
  }) => {
    await page.goto('/blueprints/routing/');
    await expect(page.locator('#hd-gate-w')).toHaveText('W = 1');
    await page.getByRole('button', { name: 'Watch burst' }).click();
    await expect(page.getByRole('slider')).toHaveValue('8170');
    await seek(page, 8500);
    await expect(page.locator('#hd-gate-w')).toHaveText('W = 3');
    const loads = page.locator('#pPending0, #pPending1, #pPending2');
    await seek(page, 10100);
    await expect(loads).toHaveText(['10', '09', '06']);
    await seek(page, 12200);
    await expect(loads).toHaveText(['10', '11', '06']);
    await seek(page, 14850);
    await expect(loads).toHaveText(['12', '11', '06']);
    await expect(page.locator('#score')).toHaveText(
      '#53 → S2 · #54 → S1 · #55 → S0'
    );
    await seek(page, 21550);
    await expect(page.locator('#hd-gate-w')).toHaveText('W = 2');
    await expect(page.locator('#pStatus2')).toHaveText('EXCLUDED');
    await expect(page.locator('#pPending2')).toHaveText('06');
  });

  test('only returned load changes the next choice; timeout leaves it unknown', async ({
    page,
  }) => {
    await page.goto('/blueprints/routing/?view=selection');
    await seek(page, 3600);
    await expect(page.locator('#pReceipt')).toHaveText('#42 → S2');
    await seek(page, 13000);
    await expect(page.locator('#hd-cnum-2')).toHaveText('08');
    await expect(page.locator('#pReceipt')).toHaveText('#43 · ACCEPTED BY S0');
    await page.getByRole('button', { name: 'Simulate timeout' }).click();
    await seek(page, 6500);
    await expect(page.locator('#pReceipt')).toHaveText('OUTCOME UNKNOWN');
    await expect(page.locator('#hd-cnum-2')).toHaveText('05');
    await expect(page.locator('#pPending2')).toHaveText('?');
  });
});

test.describe('radio and receiver', () => {
  test.use({ reducedMotion: 'reduce' });

  test('the drum replays only the two missed events to receiver B', async ({
    page,
  }) => {
    await page.goto('/blueprints/socket/');
    const counters = page.locator('#seenA, #seenB');
    await seek(page, 6000);
    await expect(counters).toHaveText(['#47', '#45']);
    await expect(page.locator('#labelB')).toHaveText('CLIENT B · OFFLINE');
    await seek(page, 8860);
    await expect(page.locator('#frameB')).toHaveText('#46');
    await expect(page.locator('#frameA')).toHaveCSS('opacity', '0');
    await seek(page, 9500);
    await expect(counters).toHaveText(['#47', '#46']);
    await seek(page, 11000);
    await expect(counters).toHaveText(['#47', '#47']);
    await expect(page.locator('#window')).toHaveText('#44 – #47');
    await seek(page, 13370);
    await expect(counters).toHaveText(['#48', '#48']);
  });

  test('a trimmed event requires resync instead of partial replay', async ({
    page,
  }) => {
    await page.goto('/blueprints/socket/');
    await page.getByRole('button', { name: /Long gap/u }).click();
    await seek(page, 12700);
    await expect(page.locator('#frameB')).toHaveText('RESYNC');
    await expect(page.locator('#trimmed')).toHaveText('#46');
    await seek(page, 14750);
    await expect(page.locator('#window')).toHaveText('#47 – #50');
    await expect(page.locator('#seenA, #seenB')).toHaveText(['#50', '#45']);
  });

  test('on reconnect the client sends the queued call but never repeats the sent one', async ({
    page,
  }) => {
    await page.goto('/blueprints/client/');
    await page.getByRole('button', { name: 'Jump to drop' }).click();
    await expect(page.locator('#saved')).toHaveText('01');
    await expect(page.locator('#result1')).toHaveText('LOST · UNKNOWN');
    await seek(page, 6000);
    await expect(page.locator('#result2')).toHaveText('UNSENT');
    await seek(page, 9000);
    await expect(page.locator('#message')).toHaveText('02 LIST');
    await seek(page, 12800);
    await expect(page.locator('#result2')).toHaveText('RESULT · 1 ITEM');
    await expect(page.locator('#summary')).toHaveText('CALLS SENT · 2');
    await page.getByRole('button', { name: 'Offline timeout' }).click();
    await seek(page, 12800);
    await expect(page.locator('#result2')).toHaveText('TIMED OUT');
    await expect(page.locator('#summary')).toHaveText('CALLS SENT · 1');
  });
});

test.describe('outbox toggle press', () => {
  test.use({ reducedMotion: 'reduce' });

  test('the viewer opens all four instruments and accepts manual stamps with steam held', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: /05 Routing/u }).click();
    const dialog = page.getByRole('dialog', { name: 'Interactive blueprints' });
    const frame = dialog.frameLocator('iframe');
    const next = dialog.getByRole('button', { name: 'Next blueprint' });
    await frame.getByRole('button', { name: /Shard selection/u }).click();
    await expect(
      frame.getByRole('button', { name: 'Simulate timeout' })
    ).toBeVisible();
    await next.click();
    await frame.getByRole('button', { name: /Long gap/u }).click();
    await expect(frame.getByRole('slider')).toHaveAttribute('max', '14750');
    await next.click();
    await frame.getByRole('button', { name: 'Jump to drop' }).click();
    await expect(frame.locator('#result1')).toHaveText('LOST · UNKNOWN');
    await next.click();
    await expect(frame.locator('#outbox [data-plate-expand]')).toBeAttached();
    await frame.locator('#steamControl').press('Enter');
    await expect(frame.locator('#steam')).toHaveText('Release steam');
    await frame.getByRole('button', { name: 'Stage Moon' }).click();
    await frame.getByRole('button', { name: 'Stage Crown' }).press('Space');
    await expect(frame.locator('#pending')).toHaveText('CLAMPED · CROWN · v42');
    await expect(frame.locator('#summary')).toContainText('0 runs');
    await frame.locator('#steam').click();
    await expect(frame.locator('#summary')).toContainText('1 run');
    await expect(frame.locator('#impressionVersion')).toHaveText('v42');
    await frame.getByRole('button', { name: resetName }).click();
    await expect(frame.getByRole('slider')).toHaveValue('0');
  });

  test('a lost ACK reuses one die for two letters but applies the value once', async ({
    page,
  }) => {
    await page.goto('/blueprints/outbox/');

    await seek(page, 2120);
    await expect(page.locator('#attempt')).toHaveText('TRY 1');
    await expect(page.locator('#impressionVersion')).toHaveText('v41');
    await seek(page, 5180);
    await expect(page.locator('#failure')).toHaveAttribute('opacity', '1');
    await expect(page.locator('#die')).toHaveAttribute('opacity', '1');
    await seek(page, 7880);
    await expect(page.locator('#attempt')).toHaveText('TRY 2');
    await expect(page.locator('#impressionVersion')).toHaveText('v41');
    await expect(page.locator('#ram')).toHaveAttribute(
      'transform',
      'translate(370 321)'
    );

    await seek(page, 11000);
    await expect(page.locator('#receivedValue')).toHaveText('02');
    await expect(page.locator('#appliedValue')).toHaveText('01');
    await expect(page.locator('#die')).toHaveAttribute('opacity', '1');
    await seek(page, 12500);
    await expect(page.locator('#pending')).toHaveText('OUTBOX EMPTY');
  });

  test('an old ACK cannot release a replacement, and rapid edits coalesce', async ({
    page,
  }) => {
    await page.goto('/blueprints/outbox/?race');
    await seek(page, 5680);
    await expect(page.locator('#state')).toHaveText('ACK v41 ≠ v42 · KEEP');
    await expect(page.locator('#dieGlyph')).toHaveAttribute('href', '#shape1');
    await expect(page.locator('#keptGlyph')).toHaveAttribute('href', '#shape0');
    await expect(page.locator('#boltSlide')).toHaveAttribute(
      'transform',
      'translate(0 0)'
    );
    await seek(page, 11440);
    await expect(page.locator('#keptVersion')).toHaveText('v42');
    await expect(page.locator('#boltSlide')).not.toHaveAttribute(
      'transform',
      'translate(0 0)'
    );
    await page.getByRole('button', { name: 'Rapid edits' }).click();
    await seek(page, 8500);
    await expect(page.locator('#keptVersion')).toHaveText('v43');
    await expect(page.locator('#receivedValue')).toHaveText('01');
  });
});

test.describe('microfilm log', () => {
  test.use({ reducedMotion: 'reduce' });

  test('reading twice copies the same frame and committing moves only that reader', async ({
    page,
  }) => {
    await page.goto('/blueprints/log/');
    const search = page.getByRole('group', { name: 'Search', exact: true });

    const analytics = page.getByRole('group', {
      name: 'Analytics',
      exact: true,
    });

    const next = page.locator('#next0, #next1');
    const read = search.getByRole('button', { name: 'Read' });
    const commit = search.getByRole('button', { name: 'Commit' });
    await expect(commit).toBeDisabled();
    await read.click();
    await expect(page.locator('#copy0-42')).toBeVisible();
    await read.click();
    await expect(page.locator('#copy0-42')).toBeVisible();
    await expect(next).toHaveText(['NEXT #42', 'NEXT #42']);
    await commit.click();
    await expect(commit).toBeDisabled();
    await expect(next).toHaveText(['NEXT #43', 'NEXT #42']);
    await analytics.getByRole('button', { name: 'Read' }).click();
    await expect(page.locator('#copy1-42')).toBeVisible();
    await expect(page.locator('#frame42')).toHaveAttribute('opacity', '1');
    await expect(page.locator('#status0, #status1')).toHaveText([
      'COMMITTED',
      'NOT COMMITTED',
    ]);
  });

  test('a reader at the tail can read again after append without moving its cursor', async ({
    page,
  }) => {
    await page.goto('/blueprints/log/');
    const search = page.getByRole('group', { name: 'Search', exact: true });
    const read = search.getByRole('button', { name: 'Read' });
    const commit = search.getByRole('button', { name: 'Commit' });
    await read.click();
    await commit.click();
    await read.click();
    await commit.click();
    await expect(read).toBeDisabled();
    await expect(page.locator('#last-record')).toHaveText('LAST #43');
    await page.getByRole('button', { name: 'Append +1' }).click();
    await expect(page.locator('#last-record')).toHaveText('LAST #44');
    await expect(page.locator('#next0, #next1')).toHaveText([
      'NEXT #44',
      'NEXT #42',
    ]);
    await read.click();
    await expect(page.locator('#copy0-44')).toContainText('SHIP');
    await expect(page.locator('#copy0-44')).toBeVisible();
    await expect(page.locator('#frame42')).toHaveAttribute('opacity', '1');
  });

  test('scrubbing the demo restores both screens and cursors', async ({
    page,
  }) => {
    await page.goto('/blueprints/log/');
    await page.getByRole('button', { name: 'Both copies' }).click();
    await expect(page.locator('#copy0-42')).toBeVisible();
    await expect(page.locator('#copy1-42')).toBeVisible();
    await expect(page.locator('#next0, #next1')).toHaveText([
      'NEXT #43',
      'NEXT #42',
    ]);
    await seek(page, 5000);
    await expect(page.locator('#next0, #next1')).toHaveText([
      'NEXT #42',
      'NEXT #42',
    ]);
    await expect(page.locator('#copy1-42')).toBeHidden();
    await expect(page.locator('#beam0')).toHaveAttribute('opacity', '1');
    await expect(page.locator('#beam1')).toHaveAttribute('opacity', '0');
    await page.getByRole('slider').press('End');
    await expect(page.locator('#next0, #next1')).toHaveText([
      'NEXT #44',
      'NEXT #43',
    ]);
  });
});

test.describe('pneumatic fanout', () => {
  test.use({ reducedMotion: 'reduce' });

  const receivers = ['consumer', 'archive', 'webhook'];

  test('acceptance records all three obligations before the first launch', async ({
    page,
  }) => {
    await page.goto('/blueprints/fanout/?fail=none');
    const sender = page.locator('#manifest');
    const counters = page.locator('.receiver [id$="Count"]');
    await seek(page, 3300);
    await expect(sender).toHaveText('#42 · ACTIVE');
    await expect(page.locator('#open')).toHaveText('3 OPEN');
    await expect(counters).toHaveText(['TRY 00', 'TRY 00', 'TRY 00']);
    await expect(
      page.getByRole('button', { name: /Watch retry/u })
    ).toBeDisabled();
    await page.getByRole('slider').press('End');
    await expect(counters).toHaveText(['TRY 01', 'TRY 01', 'TRY 01']);
    await expect(sender).toHaveText('EMPTY');
  });

  for (const jammed of receivers) {
    test(`only ${jammed} receives steam on retry`, async ({ page }) => {
      await page.goto('/blueprints/fanout/?fail=none');
      const receiver = page.getByRole('button', { name: `Jam ${jammed} once` });
      await receiver.press('Enter');
      await expect(receiver).toHaveAttribute('aria-pressed', 'true');
      await seek(page, 12500);
      await expect(page.locator('#open')).toHaveText('1 OPEN');
      await expect(page.locator(`#${jammed}Status`)).toHaveText('BACKOFF');
      await seek(page, 19500);

      const widths = await page
        .locator('[id$="Steam"]')
        .evaluateAll((pipes) =>
          pipes.map((pipe) => Number(pipe.getAttribute('width')) > 0)
        );

      expect(widths).toEqual(receivers.map((name) => name === jammed));
      await expect(page.locator('.receiver [id$="Count"]')).toHaveText(
        receivers.map((name) => (name === jammed ? 'TRY 02' : 'TRY 01'))
      );
      await expect(page.locator('#manifest')).toHaveText('#42 · ACTIVE');
      await page.getByRole('slider').press('End');
      await expect(page.locator('#manifest')).toHaveText('EMPTY');
      await expect(page.locator('#open')).toHaveText('CLEARED');
    });
  }

  test('steam recedes from the capsule before the delivery valve shuts', async ({
    page,
  }) => {
    await page.goto('/blueprints/fanout/');
    const valve = page.locator('#webhookValve');
    const tube = page.locator('#webhookRailTrace');

    async function pressureLength() {
      return parseFloat((await tube.getAttribute('stroke-dasharray'))!);
    }

    await seek(page, 21600);
    const filled = await pressureLength();
    await seek(page, 22400);
    const receding = await pressureLength();
    expect(receding).toBeGreaterThan(0);
    expect(receding).toBeLessThan(filled);
    await expect(valve).toHaveAttribute('transform', 'rotate(0)');
    await seek(page, 23100);
    expect(await pressureLength()).toBe(0);
    await expect(valve).toHaveAttribute('transform', 'rotate(0)');
    await seek(page, 23800);
    await expect(valve).toHaveAttribute('transform', 'rotate(90)');
  });

  test('the steam inlet opens Scheduler inside the viewer', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: /03 Fanout/u }).click();
    const frame = page.frameLocator('#blueprint-viewer iframe');
    await frame.getByRole('link', { name: 'Open Scheduler blueprint' }).click();
    await expect(frame.locator('#scheduler')).toBeVisible();
  });
});

test.describe('shared steam scheduler', () => {
  test.use({ reducedMotion: 'reduce' });

  test('two permits power shipping and renewal, then shipping hands off to invoicing', async ({
    page,
  }) => {
    await page.goto('/blueprints/scheduler/?t=8');
    const valves = page.locator('.station .status');
    await expect(valves).toHaveText(['PERMIT 01', 'PERMIT 02', 'WAIT · 1']);
    await expect(page.locator('#clock [data-handler="renew"]')).toHaveText(
      'renew() running'
    );
    await expect(page.locator('#invoice-attempt')).toHaveText('READY');
    await expect(page.locator('#invoiceValve')).toHaveAttribute(
      'transform',
      'rotate(0)'
    );

    await seek(page, 11300);
    await expect(page.locator('#shipValve')).toHaveAttribute(
      'transform',
      'rotate(0)'
    );
    await expect(page.locator('#busy')).toHaveText('1 / 2 IN USE');

    await seek(page, 13000);
    await expect(valves).toHaveText(['DONE ✓', 'PERMIT 02', 'PERMIT 01']);
    await expect(page.locator('#ship-result')).toHaveText('Pickup #72');
    await expect(page.locator('#invoice-attempt')).toHaveText('TRY 1');
    await page.getByRole('slider').press('End');
    await expect(valves).toHaveText(['DONE ✓', 'DONE ✓', 'DONE ✓']);
    await expect(page.locator('#invoice-result')).toHaveText('Invoice I-43');
    await expect(page.locator('#alarmTime')).toHaveText('12:00 · NEXT');
    await expect(page.locator('#busy')).toHaveText('0 / 2 IN USE');
  });

  test('the same three jobs queue behind one permit or run together with three', async ({
    page,
  }) => {
    await page.goto('/blueprints/scheduler/?permits=1&t=6');
    const valves = page.locator('.station .status');
    await expect(valves).toHaveText(['PERMIT 01', 'WAIT · 1', 'WAIT · 2']);
    await page.getByRole('button', { name: '3', exact: true }).click();
    await expectAutoplayPaused(page);
    await expect(
      page.getByRole('button', { name: /Watch handoff/u })
    ).toBeDisabled();
    await seek(page, 6000);
    await expect(valves).toHaveText(['PERMIT 01', 'PERMIT 02', 'PERMIT 03']);
    await expect(page.locator('#busy')).toHaveText('3 / 3 IN USE');
  });

  test('the connected machines open in the landing page viewer', async ({
    page,
  }) => {
    await page.goto('/');
    const scheduler = page.getByRole('link', { name: /02 Scheduler/u });
    await scheduler.click();
    const dialog = page.getByRole('dialog', { name: 'Interactive blueprints' });
    const frame = dialog.frameLocator('iframe');
    await frame.getByRole('link', { name: /Open Renew/u }).click();
    await expect(frame.locator('h1')).toContainText('DurabilityAlarms');
    await dialog.getByRole('button', { name: 'Next blueprint' }).click();
    await frame.getByRole('link', { name: /Open Ship/u }).click();
    await expect(frame.locator('#op-big-svg')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(scheduler).toBeFocused();
  });
});

test('a selection during a wake runs next without replacing the ongoing handlers', async ({
  page,
}) => {
  // Playwright's clock advances the pauses, but CSS animations use Chromium's timeline.
  const session = await page.context().newCDPSession(page);
  await session.send('Animation.setPlaybackRate', { playbackRate: 5 });
  await page.clock.install();
  await page.goto('/blueprints/alarms/');

  await expect(page.locator('[data-now]')).toHaveText('DAY 1 · 12:00');
  await expect(page.locator('.next [data-time]')).toHaveText([
    '15:00',
    '15:00',
  ]);
  await page.getByRole('button', { name: 'Replace while running' }).click();

  await expect
    .poll(
      async () => {
        await page.clock.fastForward(2_000);

        return page.locator('[data-result]').textContent();
      },
      { intervals: [100] }
    )
    .toContain('replacement kept');
  await expect(page.locator('[data-now]')).toHaveText('DAY 1 · 18:00');
  await expect(page.locator('[data-key]')).toHaveText(['KEY K3', '—', '—']);
  await expectAutoplayPaused(page);
});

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

    test('parked pins keep their labels apart after the last wake', async ({
      page,
    }) => {
      const run = page.getByRole('button', { name: 'Run next' });
      await run.click();
      await run.click();
      await run.click();

      const tickets = page.locator('.idle .ticket');
      await expect(tickets).toHaveCount(3);

      const boxes = await tickets.evaluateAll((labels) =>
        labels
          .map((label) => label.getBoundingClientRect())
          .sort((a, b) => a.top - b.top)
      );

      expect(boxes[0].bottom).toBeLessThan(boxes[1].top);
      expect(boxes[1].bottom).toBeLessThan(boxes[2].top);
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

  test('the connecting rod stays on the hammer pin through the strike and rebound', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Run next' }).click();

    const separation = await page
      .locator('.striking .hammer')
      .evaluate((hammer) => {
        const rod = hammer.querySelector<SVGGElement>('.rod')!;
        const joint = hammer.querySelector<SVGUseElement>('.joint')!;
        const pin = new DOMPoint(joint.x.baseVal.value, joint.y.baseVal.value);
        const swing = hammer.getAnimations()[0];
        swing.pause();
        const duration = Number(swing.effect!.getTiming().duration);
        const frameMs = 1000 / 60;
        let largest = 0;

        for (let time = 0; time <= duration; time += frameMs) {
          swing.currentTime = time;
          const tip = new DOMPoint().matrixTransform(rod.getCTM()!);
          const center = pin.matrixTransform(joint.getCTM()!);
          largest = Math.max(
            largest,
            Math.hypot(tip.x - center.x, tip.y - center.y)
          );
        }

        return largest;
      });

    expect(separation).toBeCloseTo(0, 3);
  });

  test('the hammer reaches the bell when it starts ringing', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Run next' }).click();

    const gap = await page.locator('.striking').evaluate((clock) => {
      const hammer = clock.querySelector<SVGCircleElement>('.hammer circle')!;
      const bell = clock.querySelector<SVGPathElement>('.bell path')!;
      const swing = hammer.parentElement!.getAnimations()[0];
      const ring = bell.parentElement!.getAnimations()[0];
      const impact = ring.effect!.getTiming().delay!;
      swing.pause();
      ring.pause();
      swing.currentTime = impact;
      ring.currentTime = impact;

      const center = new DOMPoint(
        hammer.cx.baseVal.value,
        hammer.cy.baseVal.value
      )
        .matrixTransform(hammer.getCTM()!)
        .matrixTransform(bell.getCTM()!.inverse());

      const length = bell.getTotalLength();
      let distance = Infinity;

      for (let offset = 0; offset < length; offset++) {
        const point = bell.getPointAtLength(offset);
        distance = Math.min(
          distance,
          Math.hypot(point.x - center.x, point.y - center.y)
        );
      }

      return distance - hammer.r.baseVal.value;
    });

    expect(Math.abs(gap)).toBeLessThan(1);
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
    const hammer = diagram.locator('.hammer');
    await hammer.evaluate((head) => {
      head.addEventListener('animationstart', (event) => {
        if (event.target !== head) {
          return;
        }

        head.setAttribute(
          'data-strikes',
          String(Number(head.getAttribute('data-strikes')) + 1)
        );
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
    await expect(hammer).toHaveAttribute('data-strikes', '1');
  });
});

test.describe('schedule escapement', () => {
  test.use({ reducedMotion: 'reduce' });

  test('the shorter run frees its slot while the first marble is still rolling', async ({
    page,
  }) => {
    await page.goto('/blueprints/schedule/?t=7');
    await expect(page.locator('#active')).toHaveText('2 OF 2 SLOTS BUSY');
    await expect(page.locator('#next')).toHaveText('NEXT · 10:02');
    await seek(page, 8350);
    await expect(page.locator('#slot0')).toHaveText('10:00 · RUNNING');
    await expect(page.locator('#slot1')).toHaveText('FREE');
    await expect(page.locator('#report1')).toHaveText('10:01 · COMPLETE');
    await expect(page.locator('#ticket1')).toHaveAttribute('opacity', '1');
  });

  test('a rejected ticket returns for delivery without a third run', async ({
    page,
  }) => {
    await page.goto('/blueprints/schedule/?retry&t=9.3');
    await expect(page.locator('#attempt1')).toHaveText('BACKOFF');
    await expect(page.locator('#summary')).toHaveText(
      '2 RUNS · 2 OUTCOME CALLS'
    );
    await seek(page, 9700);
    await expect(page.locator('#attempt1')).toHaveText('RETRY · 2');
    await expect(page.locator('#ticketTime1')).toHaveText('10:01');
    await expect(page.locator('#summary')).toHaveText(
      '2 RUNS · 3 OUTCOME CALLS'
    );
    await seek(page, 11100);
    await expect(page.locator('#ticket1')).toHaveAttribute('opacity', '0');
    await expect(page.locator('#active')).toHaveText('0 OF 2 SLOTS BUSY');
  });

  test('a late wake runs only the earliest missed tick and advances past all three', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: /13 Schedule/u }).click();
    const frame = page.frameLocator('#blueprint-viewer iframe');
    await expect(frame.locator('#schedule [data-plate-expand]')).toBeAttached();
    await frame.locator('#inlet').press('Enter');
    await expect(frame.getByRole('slider')).toHaveAttribute('max', '13500');
    await frame.locator('#handoff').click();
    await expect(frame.getByRole('slider')).toHaveValue('10900');
    await expect(frame.locator('#next')).toHaveText('NEXT · 10:03');
    await expect(frame.locator('#slot0')).toHaveText('10:00 · RUNNING');
    await expect(frame.locator('#slot1')).toHaveText('FREE');
    await expect(frame.locator('#summary')).toHaveText(
      '1 RUN · 0 OUTCOME CALLS'
    );
  });
});

test.describe('semaphore permit works', () => {
  test.use({ reducedMotion: 'reduce' });

  test('changing views preserves the claim and waits for confirmation before starting', async ({
    page,
  }) => {
    await page.goto('/blueprints/semaphore/?t=2.66');
    await expect(page.locator('#holderArt .boundary')).toHaveCount(4);
    await expect(page.locator('#p1Owner')).toHaveText('A');
    await expect(page.locator('#p2Owner')).toHaveText('B');
    await expect(page.locator('#summary')).toHaveText('2 CHARGED · 0 RUNNING');
    await expect(page.locator('[data-plate-expand]')).toBeAttached();
    await page.locator('#inspectB').press('Enter');
    await expect(page.locator('#queueArt')).toBeVisible();
    await expect(page.locator('#queueArt .boundary')).toHaveCount(2);
    await expect(page.getByRole('slider')).toHaveValue('2660');
    await expect(page).toHaveURL(/view=queue/u);
    await expect(page.locator('#head')).toHaveText('B1 · CLAIMING');
    await expect(page.locator('#function')).toHaveText('sync()');
    await page.locator('#step').click();
    await expect(page.locator('#function')).toHaveText('admit(items)');
    await expect(page.locator('#summary')).toHaveText('2 CHARGED · 2 RUNNING');
    await expectAutoplayPaused(page);
    const time = await page.getByRole('slider').inputValue();
    await page.locator('#inspectHolder').press('Space');
    await expect(page.locator('#holderArt')).toBeVisible();
    await expect(page.getByRole('slider')).toHaveValue(time);
  });

  test('a lost grant stays reserved until the unclaimed permit expires', async ({
    page,
  }) => {
    await page.goto('/blueprints/semaphore/?lost&t=4.39');
    await expect(page.locator('#p2State')).toHaveText('RESERVED');
    await expect(page.locator('#summary')).toHaveText('2 CHARGED · 1 RUNNING');
    await seek(page, 4400);
    await expect(page.locator('#p2State')).toHaveText('FREE');
    await expect(page.locator('#total')).toHaveText('1 / 2');
    await seek(page, 4800);
    await expect(page.locator('#p2State')).toHaveText('RESERVED');
    await expect(page.locator('#statusB')).toHaveText('G3 · GRANTED');
  });

  test('a missed release holds capacity until the holder receives the report', async ({
    page,
  }) => {
    await page.goto('/blueprints/semaphore-queue/?miss&t=7');
    await expect(page.locator('#queueArt')).toBeVisible();
    await expect(page.locator('#function')).toHaveText('finished(ids)');
    await expect(page.locator('#q2State')).toHaveText('CLAIMED');
    await seek(page, 8360);
    await expect(page.locator('#report')).toHaveText('OUTBOX · SENDING');
    await expect(page.locator('#localTotal')).toHaveText('2 / 2');
    await seek(page, 8630);
    await expect(page.locator('#q2State')).toHaveText('FREE');
    await expect(page.locator('#localTotal')).toHaveText('1 / 2');
  });

  test('the landing page opens the holder and client cutaways from their own links', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: /09 Semaphore/u }).click();
    const viewer = page.getByRole('dialog', { name: 'Interactive blueprints' });
    const frame = viewer.frameLocator('iframe');
    await expect(frame.locator('#holderArt')).toBeVisible();
    await viewer.getByRole('button', { name: 'Next blueprint' }).click();
    await expect(frame.locator('#semaphore-queue #queueArt')).toBeVisible();
    await frame.locator('#inspectHolder').click();
    await expect(frame.locator('#holderArt')).toBeVisible();
    await expect(viewer.getByRole('link')).toHaveAttribute(
      'href',
      /\/blueprints\/semaphore-queue\/\?view=holder$/u
    );
    await frame.locator('#miss').click();
    await frame.locator('#step').click();
    await expect(frame.locator('#miss')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(frame.locator('#play')).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });
});

test('Tracker stops following a replaced alarm', async ({ page }) => {
  await page.goto('/blueprints/tracker/');
  await page.getByRole('button', { name: 'Replace an alarm' }).click();
  await expect(page.locator('[data-state]').last()).toHaveText('NOT_FOUND');
  await expectAutoplayPaused(page);
});

test('links work without JavaScript and in Markdown', async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({ javaScriptEnabled: false, baseURL });
  await page.goto('/blueprints/operations/');
  await expect(page.locator('noscript p').first()).toContainText('Order #42');
  await page.goto('/');
  await page.getByRole('link', { name: /12 Socket client/u }).click();
  await expect(page.locator('.plate > svg')).toBeVisible();
  await expect(
    page.locator('noscript strong').filter({ hasText: 'Lost reply:' })
  ).toBeVisible();
  await page.goto('/blueprints/schedule/');
  await expect(page.locator('noscript p')).toContainText(
    'earliest missed tick'
  );
  await page.goto('/blueprints/semaphore-queue/');
  await expect(page.locator('noscript p')).toContainText('finished(ids)');
  const markdown = await (await page.request.get('/index.md')).text();

  for (const topic of topics) {
    expect(markdown).toContain(`/blueprints/${topic}/`);
  }

  await page.close();
});
