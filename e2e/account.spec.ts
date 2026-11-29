import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { ChatSummary } from '@chat/shared';

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PASSWORD = 'Secret-pass-1';

async function browserFor(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const res = await context.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: PASSWORD },
  });
  expect(res.ok()).toBe(true);
  return context.newPage();
}

test('delete account: owned rooms go for everyone, messages and files elsewhere stay as "Deleted user"', async ({
  browser,
}) => {
  const alice = unique();
  const bob = unique();
  const a = await browserFor(browser, alice);
  const b = await browserFor(browser, bob);

  const created = await a.request.post('/api/rooms', { data: { name: `own-${alice}` } });
  const owned = (await created.json()) as ChatSummary;
  expect((await b.request.post(`/api/rooms/${owned.id}/join`)).ok()).toBe(true);

  // Alice says something in general, Bob sits in Alice's room.
  await a.goto('/');
  await expect(a.getByTestId('connection-status')).toHaveText('Connected');
  const text = `bye from ${alice}`;
  await a.getByLabel('Message').fill(text);
  await a.getByLabel('Message').press('Enter');
  await expect(a.getByTestId('message').filter({ hasText: text })).toBeVisible();
  // ...and uploads a file there.
  await a.getByTestId('file-input').setInputFiles({
    name: `farewell-${alice}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from('so long'),
  });
  await a.getByRole('button', { name: 'Send' }).click();
  await expect(a.getByTestId('attachment-file').filter({ hasText: `farewell-${alice}.txt` })).toBeVisible();
  await b.goto(`/chats/${owned.id}`);
  await expect(b.getByTestId('chat-title')).toContainText(`own-${alice}`);

  await a.getByRole('button', { name: `Profile: ${alice}` }).click();
  await a.getByRole('link', { name: 'Account & password' }).click();
  await a.getByRole('button', { name: 'Delete account…' }).click();
  const dialog = a.getByRole('dialog', { name: 'Delete account?' });
  await expect(dialog.getByTestId('owned-rooms')).toHaveText(`#own-${alice}`);

  await dialog.getByLabel('Your password').fill('Wrong-pass-1');
  await dialog.getByRole('button', { name: 'Delete my account' }).click();
  await expect(dialog.getByText('Password is incorrect')).toBeVisible();
  await dialog.getByLabel('Your password').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Delete my account' }).click();

  await expect(a).toHaveURL(/\/login$/);
  await expect(a.getByRole('status')).toHaveText('Your account has been deleted.');

  // Bob is moved out of the deleted room live.
  await expect(b.getByTestId('notice')).toContainText('That chat is not available');
  await expect(b.getByRole('link', { name: `own-${alice}` })).toHaveCount(0);

  // Alice's message in general stays, by "Deleted user".
  await b.reload();
  const message = b.getByTestId('message').filter({ hasText: text });
  await expect(message).toBeVisible();
  await expect(message.locator('.message-author')).toHaveText('Deleted user');
  // Their file there stays downloadable for members.
  const fileMsg = b.getByTestId('message').filter({ hasText: `farewell-${alice}.txt` });
  await expect(fileMsg.locator('.message-author')).toHaveText('Deleted user');
  const [download] = await Promise.all([
    b.waitForEvent('download'),
    fileMsg.getByRole('link', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(`farewell-${alice}.txt`);
  const chunks: Buffer[] = [];
  for await (const c of await download.createReadStream()) chunks.push(c as Buffer);
  expect(Buffer.concat(chunks).toString()).toBe('so long');

  // The account is gone: signing in fails.
  await a.getByLabel('Email').fill(`${alice}@example.com`);
  await a.getByLabel('Password').fill(PASSWORD);
  await a.getByRole('button', { name: 'Sign in' }).click();
  await expect(a.getByRole('alert')).toHaveText('Invalid email or password');
});
