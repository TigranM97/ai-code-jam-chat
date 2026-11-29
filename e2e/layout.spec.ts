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

async function createRoom(page: Page, name: string, visibility: 'public' | 'private'): Promise<number> {
  const res = await page.request.post('/api/rooms', { data: { name, visibility } });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: number }).id;
}

async function say(page: Page, text: string) {
  await page.getByLabel('Message').fill(text);
  await page.getByLabel('Message').press('Enter');
  await expect(page.getByTestId('message').last()).toContainText(text);
}

const roomLink = (page: Page, name: string) => page.locator(`[data-testid="room-link"][data-room="${name}"]`);

test('top menu, profile menu and sessions page', async ({ browser }) => {
  const { page, name } = await newUser(browser);
  const nav = page.getByRole('navigation', { name: 'Main' });
  for (const link of ['Public Rooms', 'Private Rooms', 'Contacts', 'Sessions']) {
    await expect(nav.getByRole('link', { name: link })).toBeVisible();
  }
  await nav.getByRole('link', { name: 'Sessions' }).click();
  await expect(page.getByRole('heading', { name: 'Active sessions' })).toBeVisible();

  // Profile ▼ shows who is signed in and the theme choice; Escape closes it.
  const profile = page.getByRole('button', { name: `Profile: ${name}` });
  await profile.click();
  const menu = page.getByRole('group', { name: 'Profile' });
  await expect(menu).toContainText(`${name}@example.com`);
  await menu.getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await menu.getByRole('radio', { name: 'System' }).click();
  await expect.poll(() => page.locator('html').getAttribute('data-theme')).toBeNull();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Sign out' })).toBeVisible();
});

test('sidebar: search, accordion that compacts on entering a room, room info', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const tag = unique();
  const pub = `pub-${tag}`;
  const other = `other-${tag}`;
  const priv = `priv-${tag}`;
  const pubId = await createRoom(alice.page, pub, 'public');
  await createRoom(alice.page, other, 'public');
  await createRoom(alice.page, priv, 'private');
  expect((await bob.page.request.post(`/api/rooms/${pubId}/join`)).ok()).toBe(true);
  await alice.page.goto('/');
  await expect(roomLink(alice.page, pub)).toBeVisible();
  // `general` is a public room, so the private group starts collapsed.
  const privateGroup = alice.page.getByRole('button', { name: /^Private rooms/ });
  await expect(privateGroup).toHaveAttribute('aria-expanded', 'false');

  // Search filters rooms (and contacts) by name, inside collapsed groups too; Escape clears it.
  const search = alice.page.getByLabel('Find a room or contact');
  await search.fill(`priv-${tag}`);
  await expect(roomLink(alice.page, priv)).toBeVisible();
  await search.fill(`other-${tag}`);
  await expect(roomLink(alice.page, other)).toBeVisible();
  await expect(roomLink(alice.page, pub)).toHaveCount(0);
  await expect(alice.page.getByTestId('rooms-private')).toHaveCount(0);
  await search.fill(`zzz-${tag}`);
  await expect(alice.page.getByText(`Nothing matches “zzz-${tag}”.`)).toBeVisible();
  await search.press('Escape');
  await expect(roomLink(alice.page, pub)).toBeVisible();

  // Entering the private room collapses the public group (no unread there); room info shows.
  await privateGroup.click();
  await roomLink(alice.page, priv).click();
  await expect(alice.page.getByTestId('chat-title')).toContainText(priv);
  const publicGroup = alice.page.getByRole('button', { name: /^Public rooms/ });
  await expect(publicGroup).toHaveAttribute('aria-expanded', 'false');
  await expect(roomLink(alice.page, pub)).toHaveCount(0);
  await expect(alice.page.getByTestId('room-info')).toContainText('Private');
  await expect(alice.page.getByTestId('room-owner')).toHaveText(alice.name);

  // A collapsed group still shows its unread total.
  await bob.page.goto(`/chats/${pubId}`);
  await say(bob.page, 'ping');
  await expect(publicGroup.getByTestId('section-unread')).toHaveText('1');

  // Expanding shows the room with its own badge; the state survives a reload.
  await publicGroup.click();
  await expect(roomLink(alice.page, pub).getByTestId('unread')).toHaveText('1');
  const contactsGroup = alice.page.getByRole('button', { name: /^Contacts/ });
  await contactsGroup.click();
  await expect(contactsGroup).toHaveAttribute('aria-expanded', 'false');
  await alice.page.reload();
  await expect(alice.page.getByRole('button', { name: /^Contacts/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(alice.page.getByRole('button', { name: /^Public rooms/ })).toHaveAttribute(
    'aria-expanded',
    'true',
  );

  // A room the user is added to opens its group again.
  await roomLink(alice.page, pub).click();
  await expect(alice.page.getByRole('button', { name: /^Private rooms/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await createRoom(alice.page, `new-${tag}`, 'private');
  await expect(roomLink(alice.page, `new-${tag}`)).toBeVisible();
});

test('a long member list does not squeeze the sidebar: every room link stays clickable', async ({
  browser,
  request,
}) => {
  const alice = await newUser(browser);
  const tag = unique();
  const crowdId = await createRoom(alice.page, `crowd-${tag}`, 'public');
  const rooms = [];
  for (let i = 0; i < 8; i++) {
    rooms.push(`r${i}-${tag}`);
    await createRoom(alice.page, rooms[i]!, 'public');
  }
  // 60 members; `request` has its own cookie jar, each sign-up replaces the previous session.
  for (let i = 0; i < 60; i++) {
    const name = `${tag}m${i}`;
    const res = await request.post('/api/auth/register', {
      data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
    });
    expect(res.status()).toBe(201);
    expect((await request.post(`/api/rooms/${crowdId}/join`)).ok()).toBe(true);
  }

  await alice.page.goto(`/chats/${crowdId}`);
  await expect(alice.page.getByTestId('chat-title')).toContainText(`crowd-${tag}`);
  await expect(alice.page.getByRole('complementary', { name: 'Members' })).toContainText(`${tag}m59`);
  // The room list keeps its height (it used to be squeezed to 0 by a long member list), and the
  // member list still gets room for several rows.
  const height = (selector: string) => alice.page.locator(selector).evaluate((el) => el.clientHeight);
  expect(await height('.sidebar-scroll')).toBeGreaterThan(150);
  expect(await height('.member-list')).toBeGreaterThan(60);
  // The last room is scrolled into view inside the sidebar and is not covered by anything.
  await roomLink(alice.page, rooms[7]!).click({ timeout: 5000 });
  await expect(alice.page.getByTestId('chat-title')).toContainText(rooms[7]!);
});

test('smart autoscroll: follows new messages at the bottom, not when scrolled up', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const room = `scroll-${unique()}`;
  const id = await createRoom(alice.page, room, 'public');
  expect((await bob.page.request.post(`/api/rooms/${id}/join`)).ok()).toBe(true);
  await alice.page.goto(`/chats/${id}`);
  await bob.page.goto(`/chats/${id}`);
  for (let i = 0; i < 40; i++) await say(bob.page, `line ${i}\nsecond row`);

  const list = alice.page.getByTestId('messages');
  const distanceFromBottom = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(alice.page.getByTestId('message').last()).toContainText('line 39');
  await expect.poll(distanceFromBottom).toBeLessThan(5);

  await say(bob.page, 'at bottom');
  await expect(alice.page.getByTestId('message').last()).toContainText('at bottom');
  await expect.poll(distanceFromBottom).toBeLessThan(5);

  // Scrolled up to read: a new message doesn't move the view.
  await list.evaluate((el) => (el.scrollTop = 200));
  const before = await list.evaluate((el) => el.scrollTop);
  await say(bob.page, 'while reading');
  await expect(alice.page.getByTestId('message').last()).toContainText('while reading');
  expect(await list.evaluate((el) => el.scrollTop)).toBe(before);
});
