import { expect, test, type Browser, type Page } from '@playwright/test';

// §2.5.2–2.5.5: emoji, replies, editing and deletion, all live for the other side.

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

/** A message by its own text (not text quoted from another message). */
const message = (page: Page, text: string) =>
  page.getByTestId('message').filter({ has: page.locator('.message-text', { hasText: text }) });

/** Hovers a message and clicks one of its actions (Reply / Edit / Delete). */
async function act(page: Page, text: string, action: 'Reply' | 'Edit' | 'Delete') {
  const m = message(page, text);
  await m.hover();
  await m.getByRole('button', { name: action, exact: true }).click();
}

async function post(page: Page, text: string) {
  const box = page.getByLabel('Message');
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

test('emoji, reply, edit and delete in a shared chat', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const marker = unique();

  // Emoji from the picker are inserted at the caret.
  const box = alice.page.getByLabel('Message');
  await box.fill(`original ${marker}`);
  await alice.page.getByRole('button', { name: 'Insert emoji' }).click();
  await alice.page.getByRole('dialog', { name: 'Emoji' }).getByRole('button', { name: '👍' }).click();
  await expect(box).toHaveValue(`original ${marker}👍`);
  await box.press('Enter');
  await expect(message(bob.page, `original ${marker}👍`)).toBeVisible();

  // Bob replies; both see the quote.
  await act(bob.page, `original ${marker}`, 'Reply');
  await expect(bob.page.getByTestId('composer-context')).toContainText('Replying to');
  await post(bob.page, `reply ${marker}`);
  await expect(bob.page.getByTestId('composer-context')).toBeHidden();
  const reply = message(alice.page, `reply ${marker}`);
  await expect(reply.getByTestId('message-quote')).toContainText(`original ${marker}👍`);
  await expect(reply.getByTestId('message-quote')).toContainText(alice.name);

  // Bob can't edit Alice's message, or delete it in general (no admins there).
  const original = message(bob.page, `original ${marker}`);
  await original.hover();
  await expect(original.getByRole('button', { name: 'Reply' })).toBeVisible();
  await expect(original.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(original.getByRole('button', { name: 'Delete' })).toHaveCount(0);

  // Alice edits; Bob sees the new text, the "edited" mark and an updated quote.
  await act(alice.page, `original ${marker}`, 'Edit');
  await expect(box).toHaveValue(`original ${marker}👍`);
  await box.fill(`fixed ${marker}`);
  await box.press('Enter');
  const edited = message(bob.page, `fixed ${marker}`);
  await expect(edited.locator('.message-text')).toHaveText(`fixed ${marker}`);
  await expect(edited.locator('.message-edited')).toHaveText('edited');
  await expect(message(bob.page, `reply ${marker}`).getByTestId('message-quote')).toContainText(
    `fixed ${marker}`,
  );

  // Alice deletes it; it disappears for Bob and his reply quotes "Message deleted".
  await act(alice.page, `fixed ${marker}`, 'Delete');
  const dialog = alice.page.getByRole('dialog', { name: 'Delete message?' });
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(message(bob.page, `fixed ${marker}`)).toHaveCount(0);
  await expect(message(bob.page, `reply ${marker}`).getByTestId('message-quote')).toHaveText(
    /Message deleted/,
  );

  // Escape cancels a reply.
  await act(alice.page, `reply ${marker}`, 'Reply');
  await expect(alice.page.getByTestId('composer-context')).toBeVisible();
  await box.press('Escape');
  await expect(alice.page.getByTestId('composer-context')).toBeHidden();
});

test('a room owner deletes a member’s message', async ({ browser }) => {
  const owner = await newUser(browser);
  const member = await newUser(browser);
  const room = `msgs-${unique()}`;
  const created = await owner.page.request.post('/api/rooms', { data: { name: room } });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: number };
  expect((await member.page.request.post(`/api/rooms/${id}/join`)).status()).toBe(200);
  await owner.page.goto(`/chats/${id}`);
  await member.page.goto(`/chats/${id}`);
  await expect(member.page.getByTestId('connection-status')).toHaveText('Connected');

  await post(owner.page, 'house rules');
  await post(member.page, 'spam spam spam');
  // A member can't delete the owner's message.
  await message(member.page, 'house rules').hover();
  await expect(message(member.page, 'house rules').getByRole('button', { name: 'Delete' })).toHaveCount(0);

  await act(owner.page, 'spam spam spam', 'Delete');
  await owner.page
    .getByRole('dialog', { name: 'Delete message?' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await expect(message(member.page, 'spam spam spam')).toHaveCount(0);
  await expect(message(owner.page, 'spam spam spam')).toHaveCount(0);
  await expect(message(member.page, 'house rules')).toBeVisible();
});
