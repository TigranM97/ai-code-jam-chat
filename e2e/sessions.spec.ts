import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// Contexts are closed after each test so their open sockets don't slow down later specs.
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PASSWORD = 'Secret-pass-1';
const FIREFOX_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';

/** A separate browser (own cookie jar) signed in as `name`; registers the user first if asked. */
async function browserFor(
  browser: Browser,
  name: string,
  register: boolean,
  userAgent?: string,
): Promise<Page> {
  const context = await browser.newContext(userAgent ? { userAgent } : {});
  contexts.push(context);
  const res = register
    ? await context.request.post('/api/auth/register', {
        data: { email: `${name}@example.com`, username: name, password: PASSWORD },
      })
    : await context.request.post('/api/auth/login', {
        data: { email: `${name}@example.com`, password: PASSWORD },
      });
  expect(res.ok()).toBe(true);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return page;
}

test('sessions screen lists browsers live and signs out selected ones', async ({ browser }) => {
  const name = unique();
  const home = await browserFor(browser, name, true);
  const other = await browserFor(browser, name, false, FIREFOX_UA);

  await home.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Sessions' }).click();
  const rows = home.getByTestId('session');
  await expect(rows).toHaveCount(2);
  const current = home.locator('[data-testid="session"][data-current]');
  await expect(current).toContainText('This browser');
  await expect(current).toContainText('IP ');
  const firefox = rows.filter({ hasText: 'Firefox 133 on Linux' });
  await expect(firefox).toBeVisible();
  await expect(firefox).not.toContainText('This browser');

  // Signing out the other browser from here ends it at once: its open tab lands on the login page.
  await firefox.getByRole('button', { name: 'Sign out' }).click();
  await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(home.getByText('No other active sessions.')).toBeVisible();

  // A new sign-in elsewhere shows up without a reload.
  const third = await browserFor(browser, name, false, FIREFOX_UA);
  await expect(rows).toHaveCount(2);

  // Selecting this browser too asks first, then signs out both.
  for (const box of await home.getByRole('checkbox').all()) await box.check();
  await home.getByRole('button', { name: 'Sign out selected (2)' }).click();
  const dialog = home.getByRole('dialog', { name: 'Sign out this browser?' });
  await expect(dialog).toContainText('and on 1 other session');
  await dialog.getByRole('button', { name: 'Sign out' }).click();
  await expect(home.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(third.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  // The cookie is gone for good: a reload stays signed out.
  await home.reload();
  await expect(home.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('"Sign out all other sessions" keeps this browser signed in', async ({ browser }) => {
  const name = unique();
  const home = await browserFor(browser, name, true);
  const a = await browserFor(browser, name, false, FIREFOX_UA);
  const b = await browserFor(browser, name, false);

  await home.goto('/sessions');
  await expect(home.getByTestId('session')).toHaveCount(3);
  await home.getByRole('button', { name: 'Sign out all other sessions' }).click();
  await expect(home.getByTestId('session')).toHaveCount(1);
  await expect(a.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(b.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(home.getByRole('button', { name: 'Sign out all other sessions' })).toBeDisabled();
  await home.reload();
  await expect(home.getByTestId('current-user')).toHaveText(name);
});
