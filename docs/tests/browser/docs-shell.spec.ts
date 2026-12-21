import { expect, test } from '@playwright/test';

test('Nimbus keeps separate navigation entries for every primitive guide and internals deep dive', async ({
  page,
}) => {
  await page.goto('/');
  const sidebar = page.locator('[data-nb-sidebar]');
  await expect(sidebar).toHaveCount(1);
  await expect(sidebar.locator('a[href="/internals/"]')).toHaveCount(1);
  await Promise.all(
    [
      '/integrations/',
      '/integrations/tanstack-db/',
      '/integrations/vite/',
      '/transforms/',
      '/reference/transforms/',
      '/storage/',
      '/reference/migrations/',
      '/reference/storage/',
    ].map(async (href) => {
      await expect(sidebar.locator(`a[href="${href}"]`)).toBeVisible();
    })
  );
  await expect(
    sidebar
      .locator('details')
      .filter({
        has: page.locator('summary', {
          hasText: /^\s*Integrations\s*$/u,
        }),
      })
      .getByRole('link')
  ).toHaveCount(3);
  await Promise.all(
    [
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
    ].map(async (primitive) => {
      await expect(
        sidebar.locator(`a[href="/primitives/${primitive}/"]`)
      ).toHaveCount(1);
      await expect(
        sidebar.locator(`a[href="/internals/${primitive}/"]`)
      ).toHaveCount(1);
    })
  );
});

test('Static analysis keeps Oxlint and Tenet in separate groups', async ({
  page,
}) => {
  await page.goto('/');

  const analysis = page.locator('[data-nb-sidebar] details').filter({
    has: page.locator('summary', { hasText: /^\s*Static analysis\s*$/u }),
  });

  const groups = analysis.locator('details');
  await expect(groups.locator('summary')).toHaveText(['Oxlint', 'Tenet']);

  const oxlint = groups.filter({
    has: page.getByText('Oxlint', { exact: true }),
  });

  await expect(oxlint.locator('a[href="/lint/"]')).toBeVisible();
  await expect(oxlint.locator('a[href="/reference/lint/"]')).toBeVisible();

  const tenet = groups.filter({
    has: page.getByText('Tenet', { exact: true }),
  });

  await expect(tenet.locator('a[href="/tenet/"]')).toBeVisible();
  await tenet.locator('a[href="/tenet/comparisons/"]').click();
  await expect(page).toHaveURL(/\/tenet\/comparisons\/$/u);
});

test('Nimbus searches the built Pagefind index', async ({ page }) => {
  await page.goto('/');
  await page.locator('[data-search-trigger]').first().click();

  const dialog = page.getByRole('dialog', {
    name: 'Search documentation',
    exact: true,
  });

  await expect(dialog).toBeVisible();
  await dialog.locator('[data-search-input]').fill('Semaphore');
  await expect(dialog.locator('[data-search-results]')).toBeVisible();
  await expect(dialog.locator('[data-search-results]')).toContainText(
    'Semaphore'
  );
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
});
