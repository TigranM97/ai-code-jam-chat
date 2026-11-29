import { expect, test, type Browser, type Page } from '@playwright/test';

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

/** A fresh browser context signed in as a newly registered user. */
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

const messages = (page: Page) => page.getByTestId('message');

test('global chat: live delivery, multiline, history after reload and while offline', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const marker = unique();

  // Alice sends; Bob sees it live. Shift+Enter makes a newline, Enter sends.
  const box = alice.page.getByLabel('Message');
  await box.fill(`hello ${marker}`);
  await box.press('Shift+Enter');
  await box.pressSequentially('second line');
  await box.press('Enter');
  await expect(box).toHaveValue('');

  const fromAlice = messages(bob.page).filter({ hasText: `hello ${marker}` });
  await expect(fromAlice).toContainText(alice.name);
  await expect(fromAlice.locator('.message-text')).toHaveText(`hello ${marker}\nsecond line`);

  // Bob answers with the Send button.
  await bob.page.getByLabel('Message').fill(`hi ${marker}`);
  await bob.page.getByRole('button', { name: 'Send' }).click();
  await expect(messages(alice.page).filter({ hasText: `hi ${marker}` })).toContainText(bob.name);

  // Bob goes offline; Alice keeps talking; Bob gets it from history when he comes back.
  const bobUrl = bob.page.url();
  const context = bob.page.context();
  await bob.page.close();
  await alice.page.getByLabel('Message').fill(`while you were away ${marker}`);
  await alice.page.getByLabel('Message').press('Enter');
  await expect(messages(alice.page).last()).toContainText(`while you were away ${marker}`);

  const bobAgain = await context.newPage();
  await bobAgain.goto(bobUrl);
  const tail = messages(bobAgain);
  await expect(tail.filter({ hasText: `while you were away ${marker}` })).toBeVisible();
  // Chronological order is kept.
  const texts = await tail.locator('.message-text').allInnerTexts();
  const order = [`hello ${marker}`, `hi ${marker}`, `while you were away ${marker}`].map((t) =>
    texts.findIndex((x) => x.startsWith(t)),
  );
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order.every((i) => i >= 0)).toBe(true);
});

test('a dropped connection catches up on missed messages without a reload', async ({ browser }) => {
  const alice = await newUser(browser);
  const marker = unique();

  // Bob's Socket.IO traffic goes through routes we can cut: while `down`, polling requests fail
  // and new WebSockets are refused. (Offline emulation doesn't close a localhost WebSocket.)
  let down = false;
  const open: { close: () => Promise<void> }[] = [];
  const bobContext = await browser.newContext();
  await bobContext.route('**/socket.io/**', (route) => (down ? route.abort() : route.continue()));
  await bobContext.routeWebSocket('**/socket.io/**', (ws) => {
    if (down) return void ws.close();
    open.push(ws, ws.connectToServer());
  });
  const bobName = unique();
  const res = await bobContext.request.post('/api/auth/register', {
    data: { email: `${bobName}@example.com`, username: bobName, password: 'Secret-pass-1' },
  });
  expect(res.status()).toBe(201);
  const bob = { page: await bobContext.newPage() };
  await bob.page.goto('/');
  await expect(bob.page.getByTestId('connection-status')).toHaveText('Connected');

  expect(open).toHaveLength(2); // the client connects over WebSocket directly
  down = true;
  await Promise.all(open.splice(0).map((ws) => ws.close()));
  await expect(bob.page.getByTestId('connection-status')).toHaveText('Reconnecting…', {
    timeout: 30_000,
  });

  for (const n of [1, 2, 3]) {
    await alice.page.getByLabel('Message').fill(`missed ${n} ${marker}`);
    await alice.page.getByLabel('Message').press('Enter');
    await expect(messages(alice.page).last()).toContainText(`missed ${n} ${marker}`);
  }

  down = false;
  await expect(bob.page.getByTestId('connection-status')).toHaveText('Connected', {
    timeout: 30_000,
  });
  const missed = messages(bob.page).filter({ hasText: marker });
  await expect(missed).toHaveCount(3);
  await expect(missed.locator('.message-text')).toHaveText([1, 2, 3].map((n) => `missed ${n} ${marker}`));
});
