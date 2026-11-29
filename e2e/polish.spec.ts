import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function signUp(context: BrowserContext): Promise<{ page: Page; name: string }> {
  const name = unique();
  const res = await context.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
  });
  expect(res.status()).toBe(201);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return { page, name };
}

const newUser = async (browser: Browser) => signUp(await browser.newContext());
const toasts = (page: Page) => page.getByTestId('toast');

test('leaving every room shows a toast and an empty state with ways back in', async ({ browser }) => {
  const { page } = await newUser(browser);

  await page.getByRole('button', { name: 'Leave' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Leave room' }).click();

  await expect(toasts(page)).toHaveText(/You left #general\./);
  const empty = page.getByTestId('no-chats');
  await expect(empty).toContainText('You are not in any room yet');
  await expect(page.getByTestId('notice')).toHaveCount(0);

  // The toast can be dismissed.
  await toasts(page).getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(toasts(page)).toHaveCount(0);

  // "Create room" opens the dialog right from the empty state.
  await empty.getByRole('button', { name: 'Create room' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog' }).click();

  // "Browse public rooms" leads back in.
  await empty.getByRole('link', { name: 'Browse public rooms' }).click();
  await expect(page).toHaveURL(/\/rooms$/);
  await page
    .locator('[data-testid="catalog-room"][data-name="general"]')
    .getByRole('button', { name: 'Join' })
    .click();
  await expect(page.getByTestId('chat-title')).toHaveText('# general');
});

test('a lost connection is reported on any page, and so is the reconnect', async ({ browser }) => {
  // Same technique as chat.spec: Socket.IO traffic goes through routes we can cut.
  let down = false;
  const open: { close: () => Promise<void> }[] = [];
  const context = await browser.newContext();
  await context.route('**/socket.io/**', (route) => (down ? route.abort() : route.continue()));
  await context.routeWebSocket('**/socket.io/**', (ws) => {
    if (down) return void ws.close();
    open.push(ws, ws.connectToServer());
  });
  const { page } = await signUp(context);

  // On a page without a chat (no connection pill there).
  await page.getByRole('link', { name: 'Contacts' }).click();
  await expect(page.getByTestId('connection-status')).toHaveCount(0);

  down = true;
  await Promise.all(open.splice(0).map((ws) => ws.close()));
  const lost = toasts(page).filter({ hasText: 'Connection lost. Reconnecting…' });
  await expect(lost).toBeVisible({ timeout: 30_000 });
  await expect(lost).toHaveAttribute('data-kind', 'error');

  down = false;
  await expect(toasts(page).filter({ hasText: 'Reconnected.' })).toBeVisible({ timeout: 30_000 });
  await expect(lost).toHaveCount(0);
});

test('a failed sign-out is reported instead of doing nothing', async ({ browser }) => {
  const { page } = await newUser(browser);
  const signOut = page.getByRole('banner').getByRole('button', { name: 'Sign out' });

  await page.route('**/api/auth/logout', (route) => route.abort());
  await signOut.click();
  await expect(toasts(page)).toHaveText(/Could not sign out/);
  await expect(page).not.toHaveURL(/\/login$/);

  await page.unroute('**/api/auth/logout');
  await signOut.click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByTestId('toaster')).toHaveCount(0);
});
