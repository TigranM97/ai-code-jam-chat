import { expect, test, type Browser, type Page } from '@playwright/test';

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function newUser(browser: Browser): Promise<{ page: Page; name: string }> {
  const name = unique();
  const context = await browser.newContext();
  const res = await context.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
  });
  expect(res.status()).toBe(201);
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return { page, name };
}

/** The smallest valid PNG (1×1). */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('send a file with a comment, paste an image; members download, others cannot', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);

  // Alice creates a room; Bob joins and opens it.
  const room = `files-${unique()}`;
  const created = await alice.page.request.post('/api/rooms', { data: { name: room } });
  const chatId = ((await created.json()) as { id: number }).id;
  expect((await bob.page.request.post(`/api/rooms/${chatId}/join`)).status()).toBe(200);
  for (const { page } of [alice, bob]) {
    await page.goto(`/chats/${chatId}`);
    await expect(page.getByTestId('chat-title')).toContainText(room);
  }

  // Upload button: pick a file, add a comment, send.
  await alice.page.getByTestId('file-input').setInputFiles({
    name: 'meeting notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('agenda: ship it'),
  });
  await expect(alice.page.getByTestId('composer-file')).toContainText('meeting notes.txt');
  await expect(alice.page.getByLabel('Message')).toHaveAttribute('placeholder', 'Add a comment (optional)');
  await alice.page.getByLabel('Message').fill('notes from today');
  await alice.page.getByRole('button', { name: 'Send' }).click();
  await expect(alice.page.getByTestId('composer-file')).toHaveCount(0);

  // Bob sees it live with the original name and the comment, and downloads it.
  const fileMsg = bob.page.getByTestId('message').filter({ has: bob.page.getByTestId('attachment-file') });
  await expect(fileMsg).toContainText('meeting notes.txt');
  await expect(fileMsg).toContainText('notes from today');
  const [download] = await Promise.all([
    bob.page.waitForEvent('download'),
    fileMsg.getByRole('link', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('meeting notes.txt');
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  expect(Buffer.concat(chunks).toString()).toBe('agenda: ship it');

  // Copy and paste: an image pasted into the message box is attached; Enter sends it without text.
  await alice.page.getByLabel('Message').focus();
  await alice.page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    const box = document.querySelector('textarea[aria-label="Message"]')!;
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG_BASE64);
  await expect(alice.page.getByTestId('composer-file')).toContainText('image.png');
  await alice.page.getByLabel('Message').press('Enter');
  for (const { page } of [alice, bob]) {
    const img = page.getByTestId('attachment-image').locator('img');
    await expect(img).toHaveAttribute('alt', 'image.png');
    // Loaded through the authorized endpoint.
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  }

  // Too big for an image: refused in the composer before uploading.
  await alice.page.getByTestId('file-input').setInputFiles({
    name: 'huge.png',
    mimeType: 'image/png',
    buffer: Buffer.alloc(3 * 1024 * 1024 + 1),
  });
  await expect(alice.page.getByRole('status')).toHaveText('Images can be at most 3.0 MB');
  await expect(alice.page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await alice.page.getByRole('button', { name: 'Remove attachment' }).click();
  await expect(alice.page.getByTestId('composer-file')).toHaveCount(0);

  // Once Bob leaves the room, its files are no longer his to download.
  const imgSrc = await bob.page.getByTestId('attachment-image').locator('img').getAttribute('src');
  expect((await bob.page.request.get(imgSrc!)).status()).toBe(200);
  expect((await bob.page.request.post(`/api/rooms/${chatId}/leave`)).status()).toBe(204);
  expect((await bob.page.request.get(imgSrc!)).status()).toBe(404);
});

test('files in a frozen DM stay readable; a refused file shows as unavailable', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const idOf = async (page: Page) =>
    ((await (await page.request.get('/api/auth/me')).json()) as { user: { id: number } }).user.id;
  await alice.page.request.post('/api/friends/requests', { data: { username: bob.name } });
  await bob.page.request.post('/api/friends/requests', { data: { username: alice.name } });
  const dm = await alice.page.request.post(`/api/dms/${await idOf(bob.page)}`);
  const dmId = ((await dm.json()) as { id: number }).id;
  for (const { page } of [alice, bob]) await page.goto(`/chats/${dmId}`);

  await alice.page.getByTestId('file-input').setInputFiles({
    name: 'contract.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('signed'),
  });
  await alice.page.getByRole('button', { name: 'Send' }).click();
  await expect(alice.page.getByTestId('composer-file')).toHaveCount(0);
  await alice.page.getByTestId('file-input').setInputFiles({
    name: 'pic.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PNG_BASE64, 'base64'),
  });
  await alice.page.getByRole('button', { name: 'Send' }).click();
  await expect(bob.page.getByTestId('attachment-image')).toHaveCount(1);

  // Alice bans Bob: the DM is read-only, but both still read its files.
  expect((await alice.page.request.put(`/api/user-bans/${await idOf(bob.page)}`)).status()).toBe(204);
  await expect(bob.page.getByLabel('Message')).toBeDisabled();
  await bob.page.reload();
  const img = bob.page.getByTestId('attachment-image').locator('img');
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
  const fileMsg = bob.page.getByTestId('attachment-file');
  const [download] = await Promise.all([
    bob.page.waitForEvent('download'),
    fileMsg.getByRole('link', { name: 'Download' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('contract.txt');

  // When the server refuses (access lost while the chat is still on screen), say so.
  await bob.page.route('**/api/attachments/**', (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"File not found"}' }),
  );
  await fileMsg.getByRole('link', { name: 'Download' }).click();
  await expect(fileMsg.getByRole('status')).toHaveText('File unavailable');
  await expect(fileMsg.getByRole('link', { name: 'Download' })).toHaveCount(0);
  await bob.page.reload();
  await expect(bob.page.getByTestId('attachment-unavailable')).toContainText('Image unavailable');
  await expect(bob.page.getByTestId('attachment-unavailable')).toContainText('pic.png');
});
