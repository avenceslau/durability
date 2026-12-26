import { expect, test, type Page } from '@playwright/test';

const repository = 'https://github.com/example/workers';

async function openPlayground(page: Page) {
  await page.goto('/tenet/playground/');

  return {
    input: page.getByLabel('Public GitHub repository or pull request URL'),
    status: page.locator('[data-tenet] [role=status]'),
  };
}

for (const width of [1280, 360]) {
  test(`analyze a repository and fork PR by URL at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto('/tenet/');
    expect(
      requests.some((url) => /Playground|\.wasm|\/github$/.test(url))
    ).toBe(false);

    const { input, status } = await openPlayground(page);
    await input.fill(repository);

    const request = page.waitForRequest('**/github');
    await input.press('Enter');
    expect((await request).postDataJSON()).toEqual({ url: repository });
    await expect(status).toContainText('No breaking changes');
    await expect(page.getByText('Default branch HEAD')).toBeVisible();
    await expect(page.getByText(/^First parent/)).toBeVisible();

    await input.fill(`${repository}/pull/1`);
    await expect(status).toBeEmpty();
    await page.getByRole('button', { name: 'Analyze' }).click();
    await expect(status).toHaveText('Breaking changes found');
    await expect(page.getByText(/^Merge base/)).toBeVisible();
    await expect(page.getByText('Pull request #1 head')).toBeVisible();
    await expect(
      page.getByText('1/1 Workers · 1/1 RPC methods analyzed')
    ).toHaveCount(2);
    await page.locator('[data-tenet] summary').last().click();
    await expect(
      page.getByText('Worker: shop · Package root: .').last()
    ).toBeVisible();
    await expect(page.getByText(/GitHub: .* bytes read/)).toBeVisible();
    await expect(page.getByText('Shop.lookup (id)')).toBeVisible();
    await expect(
      page.getByText(/changed from 'string' to 'number'/)
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'src/index.ts#L4' })
    ).toHaveAttribute(
      'href',
      `https://github.com/contributor1/workers/blob/${'c'.repeat(40)}/src/index.ts#L4`
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth)
    ).toBeLessThanOrEqual(width);
    expect(
      requests.filter((url) => /\.wasm|^https:\/\/.*github\.com/.test(url))
    ).toEqual([]);

    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    await expect(status).toBeEmpty();
    await expect(page.getByText('Shop.lookup (id)')).toHaveCount(0);
  });
}

test('partial findings remain visible alongside coverage gaps', async ({
  page,
}) => {
  const { input, status } = await openPlayground(page);
  await input.fill(`${repository}/pull/2`);
  await input.press('Enter');
  await expect(status).toHaveText('Incomplete analysis');
  await expect(page.getByText(/executable configuration/)).toBeVisible();
  await expect(page.getByText('Shop.lookup (id)')).toBeVisible();
});

for (const [repo, message] of [
  ['initial', 'No baseline'],
  ['empty', 'No Workers found'],
  ['private', 'Private, inaccessible or missing GitHub resource'],
]) {
  test(`show ${message} instead of a verdict`, async ({ page }) => {
    const { input, status } = await openPlayground(page);
    await input.fill(`https://github.com/example/${repo}`);
    await input.press('Enter');
    await expect(status).toContainText(message);
  });
}

test('reset cancels a pending check and returns focus to the URL', async ({
  page,
}) => {
  const { input, status } = await openPlayground(page);

  const cancelled = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith('/github')
  );

  await page.route('**/github', () => cancelled);
  await input.fill(repository);
  await input.press('Enter');
  await expect(status).toContainText('Reading public files');
  await page.getByRole('button', { name: 'Reset' }).click();
  expect((await cancelled).failure()?.errorText).toBe('net::ERR_ABORTED');
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(status).toBeEmpty();
});

for (const httpStatus of [202, 206]) {
  test(`HTTP ${httpStatus} cannot confirm a clean comparison`, async ({
    page,
  }) => {
    await page.route('**/github', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, status: httpStatus });
    });

    const { input, status } = await openPlayground(page);
    await input.fill(repository);
    await input.press('Enter');
    await expect(status).toHaveText(
      'Incomplete analysis: The Worker did not return a valid Tenet report.'
    );
  });
}

test('a clean status cannot override a Worker coverage gap', async ({
  page,
}) => {
  await page.route('**/github', async (route) => {
    const response = await route.fetch();
    const report = await response.json();
    report.head.workers[0].gaps.push('Missing import: ./types');
    await route.fulfill({ json: report });
  });

  const { input, status } = await openPlayground(page);
  await input.fill(repository);
  await input.press('Enter');
  await expect(status).toHaveText('Incomplete analysis');
  await expect(page.getByText(/Missing import/)).toBeVisible();
});

test('reject credentials before sending and missing coverage before reporting', async ({
  page,
}) => {
  const { input, status } = await openPlayground(page);
  let requests = 0;
  await page.route('**/github', (route) => {
    requests++;

    return route.fulfill({
      json: { status: 'no_breaking_changes', findings: [] },
    });
  });
  await input.fill('https://user@github.com/example/workers');
  await input.press('Enter');
  await expect(status).toContainText('without credentials');
  expect(requests).toBe(0);

  await input.fill(repository);
  await input.press('Enter');
  await expect(status).toContainText('did not return a valid Tenet report');
});
