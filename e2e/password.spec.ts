import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// Password reset emails go to the compose Mailpit; its API is read here.
const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PASSWORD = 'Secret-pass-1';

async function browserFor(browser: Browser, name: string, register: boolean): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const res = await context.request.post(register ? '/api/auth/register' : '/api/auth/login', {
    data: { email: `${name}@example.com`, username: name, password: PASSWORD },
  });
  expect(res.ok()).toBe(true);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return page;
}

interface MailpitSummary {
  ID: string;
}

/** The reset link from the newest email to `to` in Mailpit (polls until it arrives). */
async function resetLinkFor(to: string): Promise<string> {
  let link = '';
  await expect
    .poll(
      async () => {
        const search = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
        const { messages } = (await search.json()) as { messages: MailpitSummary[] };
        if (!messages[0]) return '';
        const msg = await fetch(`${MAILPIT}/api/v1/message/${messages[0].ID}`);
        const { Text } = (await msg.json()) as { Text: string };
        link = /http\S+\/reset-password#token=[\w-]+/.exec(Text)?.[0] ?? '';
        return link;
      },
      { timeout: 10_000 },
    )
    .not.toBe('');
  return link;
}

test('forgot password → email in Mailpit → new password works, old one and other sessions do not', async ({
  page,
  browser,
}) => {
  const name = unique();
  const email = `${name}@example.com`;
  const other = await browserFor(browser, name, true);

  await page.goto('/login');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  await expect(page.getByRole('heading', { name: 'Forgot password' })).toBeVisible();
  await page.getByLabel('Email').fill(email.toUpperCase());
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('status')).toContainText('If an account with that email exists');

  const link = await resetLinkFor(email);
  expect(link.startsWith('http://localhost:3100/reset-password#token=')).toBe(true);
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Reset password' })).toBeVisible();

  // Policy checklist + mismatch are checked before anything is sent.
  await page.getByLabel('New password', { exact: true }).fill('weak');
  await expect(page.locator('li[data-rule="length"]')).not.toHaveClass('ok');
  await page.getByLabel('Confirm new password').fill('weak');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByText(/^Password needs:/)).toBeVisible();
  await page.getByLabel('New password', { exact: true }).fill('Fresh-pass-42');
  await page.getByLabel('Confirm new password').fill('Fresh-pass-41');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByText('Passwords do not match')).toBeVisible();

  await page.getByLabel('Confirm new password').fill('Fresh-pass-42');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole('status')).toHaveText(
    'Your password has been changed. Sign in with the new password.',
  );
  // The browser that was signed in with the old password is signed out live.
  await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Invalid email or password');
  await page.getByLabel('Password').fill('Fresh-pass-42');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('current-user')).toHaveText(name);

  // The link is single-use.
  await page.goto(link);
  await page.getByLabel('New password', { exact: true }).fill('Other-pass-77');
  await page.getByLabel('Confirm new password').fill('Other-pass-77');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByRole('alert')).toHaveText(
    'This reset link is invalid or has expired. Request a new one.',
  );
});

test('reset page without a token says the link is incomplete', async ({ page }) => {
  await page.goto('/reset-password');
  await expect(page.getByRole('alert')).toContainText('This reset link is incomplete');
  await page.getByRole('link', { name: 'Request a new link' }).click();
  await expect(page).toHaveURL(/\/forgot-password$/);
});

test('change password from the profile menu keeps this browser and signs out the others', async ({
  browser,
}) => {
  const name = unique();
  const home = await browserFor(browser, name, true);
  const other = await browserFor(browser, name, false);

  await home.getByRole('button', { name: `Profile: ${name}` }).click();
  await home.getByRole('link', { name: 'Account & password' }).click();
  await expect(home.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  await expect(home.getByText(`${name}@example.com`)).toBeVisible();

  await home.getByLabel('Current password').fill('Wrong-pass-1');
  await home.getByLabel('New password', { exact: true }).fill('Changed-pass-5');
  await home.getByLabel('Confirm new password').fill('Changed-pass-5');
  await home.getByRole('button', { name: 'Change password' }).click();
  await expect(home.getByText('Current password is incorrect')).toBeVisible();

  await home.getByLabel('Current password').fill(PASSWORD);
  await home.getByRole('button', { name: 'Change password' }).click();
  await expect(home.getByText('Password changed. 1 other session was signed out.')).toBeVisible();
  await expect(home.getByLabel('Current password')).toHaveValue('');
  await expect(other.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  // This browser stays signed in, also after a reload.
  await home.reload();
  await expect(home.getByTestId('current-user')).toHaveText(name);
  await expect(home.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();

  const res = await home.request.post('/api/auth/login', {
    data: { email: `${name}@example.com`, password: 'Changed-pass-5' },
  });
  expect(res.ok()).toBe(true);
});
