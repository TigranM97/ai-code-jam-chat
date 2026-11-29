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

const roomLink = (page: Page, name: string) => page.locator(`[data-testid="room-link"][data-room="${name}"]`);
const contact = (page: Page, username: string) =>
  page.getByTestId('contact').and(page.locator(`[data-username="${username}"]`));

async function say(page: Page, text: string) {
  await page.getByLabel('Message').fill(text);
  await page.getByLabel('Message').press('Enter');
  await expect(page.getByTestId('message').last()).toContainText(text);
}

test('unread badges count up live, clear on open, stay cleared while open, and sync across tabs', async ({
  browser,
}) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  for (const [who, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    expect(
      (await who.page.request.post('/api/friends/requests', { data: { username: other.name } })).ok(),
    ).toBe(true);
  }
  const room = `lab-${unique()}`;
  const created = await alice.page.request.post('/api/rooms', { data: { name: room } });
  const roomId = ((await created.json()) as { id: number }).id;
  expect((await bob.page.request.post(`/api/rooms/${roomId}/join`)).ok()).toBe(true);

  // Bob stays in general; a second tab of his sits on the Contacts page.
  const bobTab2 = await bob.page.context().newPage();
  await bobTab2.goto('/contacts');
  await expect(roomLink(bob.page, room)).toBeVisible();
  await expect(roomLink(bob.page, room).getByTestId('unread')).toHaveCount(0);

  await alice.page.goto(`/chats/${roomId}`);
  await say(alice.page, 'first');
  await say(alice.page, 'second');
  await expect(roomLink(bob.page, room).getByTestId('unread')).toHaveText('2');
  await expect(roomLink(bobTab2, room).getByTestId('unread')).toHaveText('2');
  await expect(bob.page).toHaveTitle('(2) Chat');

  // A DM message shows on the contact.
  await contact(alice.page, bob.name).click();
  await expect(alice.page.getByTestId('chat-title')).toContainText(`@ ${bob.name}`);
  await say(alice.page, 'psst');
  await expect(contact(bob.page, alice.name).getByTestId('unread')).toHaveText('1');
  await expect(bob.page).toHaveTitle('(3) Chat');

  // Opening the room clears its badge, in the other tab too.
  await roomLink(bob.page, room).click();
  await expect(bob.page.getByTestId('message')).toHaveText([/first/, /second/]);
  await expect(roomLink(bob.page, room).getByTestId('unread')).toHaveCount(0);
  await expect(roomLink(bobTab2, room).getByTestId('unread')).toHaveCount(0);
  await expect(bob.page).toHaveTitle('(1) Chat');

  // New messages while the room is open don't bring the badge back, even after a reload.
  await alice.page.goto(`/chats/${roomId}`);
  await say(alice.page, 'third');
  await expect(bob.page.getByTestId('message').last()).toContainText('third');
  await expect(roomLink(bobTab2, room).getByTestId('unread')).toHaveCount(0);
  await bob.page.reload();
  await expect(bob.page.getByTestId('connection-status')).toHaveText('Connected');
  await expect(roomLink(bobTab2, room).getByTestId('unread')).toHaveCount(0);

  // Opening the DM clears the contact's badge.
  await contact(bob.page, alice.name).click();
  await expect(bob.page.getByTestId('message')).toHaveText([/psst/]);
  await expect(contact(bobTab2, alice.name).getByTestId('unread')).toHaveCount(0);
  await expect(bob.page).toHaveTitle('Chat');
  // The room, now not open, starts counting again.
  await say(alice.page, 'fourth');
  await expect(roomLink(bob.page, room).getByTestId('unread')).toHaveText('1');
});
