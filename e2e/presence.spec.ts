import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

const unique = () => `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function newUser(browser: Browser): Promise<{ context: BrowserContext; page: Page; name: string }> {
  const name = unique();
  const context = await browser.newContext();
  const res = await context.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
  });
  expect(res.status()).toBe(201);
  const page = await openTab(context);
  return { context, page, name };
}

async function openTab(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return page;
}

const member = (page: Page, username: string) =>
  page.getByTestId('member').and(page.locator(`[data-username="${username}"]`));

test('presence: online across tabs, offline when the last tab closes (< 2s)', async ({ browser }) => {
  const alice = await newUser(browser);
  await expect(member(alice.page, alice.name)).toHaveAttribute('data-status', 'online');

  const bob = await newUser(browser);
  // Bob registered after Alice loaded the list: he appears live.
  await expect(member(alice.page, bob.name)).toHaveAttribute('data-status', 'online', { timeout: 2_000 });
  await expect(member(bob.page, alice.name)).toHaveAttribute('data-status', 'online');

  // A second tab, then closing the first: still online.
  const bobTab2 = await openTab(bob.context);
  await bob.page.close();
  await alice.page.waitForTimeout(500);
  await expect(member(alice.page, bob.name)).toHaveAttribute('data-status', 'online');

  // Last tab closed → offline, within the 2s the spec allows.
  await bobTab2.close();
  await expect(member(alice.page, bob.name)).toHaveAttribute('data-status', 'offline', { timeout: 2_000 });
});
