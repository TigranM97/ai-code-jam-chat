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

async function createRoom(page: Page, name: string, description: string, priv = false) {
  await page.getByRole('button', { name: '+ Create room' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create room' });
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByLabel('Description').fill(description);
  if (priv) await dialog.getByLabel(/^Private/).check();
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('chat-title')).toContainText(name);
}

test('create a room, find it in the catalog, edit its settings', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const pub = `room-${unique()}`;
  const priv = `secret-${unique()}`;

  // Alice creates a public room: she lands in it and it shows in her sidebar.
  await createRoom(alice.page, pub, 'All about testing');
  await expect(alice.page).toHaveURL(/\/chats\/\d+$/);
  await expect(alice.page.getByTestId('chat-description')).toHaveText('All about testing');
  await expect(alice.page.getByTestId('rooms-public').getByText(pub)).toBeVisible();
  await alice.page.getByLabel('Message').fill('first!');
  await alice.page.getByLabel('Message').press('Enter');
  await expect(alice.page.getByTestId('message').last()).toContainText('first!');

  // A duplicate name (any case) is rejected inline.
  await alice.page.getByRole('button', { name: '+ Create room' }).click();
  const dialog = alice.page.getByRole('dialog', { name: 'Create room' });
  await dialog.getByLabel('Name').fill(pub.toUpperCase());
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog.getByText('Room name is taken')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // A private room goes to the private group and stays out of the catalog.
  await createRoom(alice.page, priv, 'hush', true);
  await expect(alice.page.getByTestId('rooms-private').getByText(priv)).toBeVisible();

  // Bob searches the catalog: sees the public room with its member count, not the private one.
  await bob.page.getByRole('link', { name: 'Public Rooms' }).click();
  await bob.page.getByLabel('Search rooms').fill(pub);
  const entry = bob.page.getByTestId('catalog-room').filter({ hasText: pub });
  await expect(entry).toContainText('All about testing');
  await expect(entry.getByTestId('member-count')).toHaveText('1 member');
  await expect(bob.page.getByTestId('catalog-room')).toHaveCount(1);
  await bob.page.getByLabel('Search rooms').fill(priv);
  await expect(bob.page.getByText(`No public rooms match “${priv}”.`)).toBeVisible();

  // Alice renames the public room and changes its description from the settings dialog. Being in
  // the private room compacted the sidebar, so the public group is collapsed: expand it first.
  const publicGroup = alice.page.getByRole('button', { name: /^Public rooms/ });
  await expect(publicGroup).toHaveAttribute('aria-expanded', 'false');
  await publicGroup.click();
  await alice.page.getByTestId('rooms-public').getByText(pub).click();
  await alice.page.getByRole('button', { name: 'Manage room' }).click();
  const settings = alice.page.getByRole('dialog', { name: /Manage room/ });
  await settings.getByRole('tab', { name: 'Settings' }).click();
  const renamed = `${pub}-new`;
  await settings.getByLabel('Name').fill(renamed);
  await settings.getByLabel('Description').fill('Renamed room');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect(settings.getByText('Changes saved.')).toBeVisible();
  await settings.getByRole('button', { name: 'Close dialog' }).click();
  await expect(settings).toBeHidden();
  await expect(alice.page.getByTestId('chat-title')).toContainText(renamed);
  await expect(alice.page.getByTestId('chat-description')).toHaveText('Renamed room');
  await expect(alice.page.getByTestId('message').last()).toContainText('first!');

  // Bob's catalog picks up the new name (socket-free: just search again).
  await bob.page.getByLabel('Search rooms').fill(renamed);
  await expect(bob.page.getByTestId('catalog-room').filter({ hasText: renamed })).toContainText(
    'Renamed room',
  );

  // Bob joins from the catalog and lands in the room; Alice sees him in the member list live.
  await bob.page
    .getByTestId('catalog-room')
    .filter({ hasText: renamed })
    .getByRole('button', { name: 'Join' })
    .click();
  await expect(bob.page.getByTestId('chat-title')).toContainText(renamed);
  await expect(bob.page.getByTestId('message').last()).toContainText('first!');
  await expect(alice.page.locator(`[data-testid="member"][data-username="${bob.name}"]`)).toBeVisible();

  // The owner has no Leave button; Bob leaves and is sent back to general.
  await expect(alice.page.getByRole('button', { name: 'Leave' })).toHaveCount(0);
  await bob.page.getByRole('button', { name: 'Leave' }).click();
  await bob.page.getByRole('dialog').getByRole('button', { name: 'Leave room' }).click();
  await expect(bob.page.getByTestId('chat-title')).toContainText('general');
  await expect(bob.page.getByTestId('notice')).toHaveCount(0); // leaving yourself isn't "lost access"
  await expect(bob.page.getByTestId('rooms-public').getByText(renamed)).toHaveCount(0);
  await expect(alice.page.locator(`[data-testid="member"][data-username="${bob.name}"]`)).toHaveCount(0);

  // Nobody moderates `general`, so Bob has no Manage room button there.
  await bob.page.goto('/');
  await expect(bob.page.getByTestId('chat-title')).toContainText('general');
  await expect(bob.page.getByRole('button', { name: 'Manage room' })).toHaveCount(0);
});

test('losing access is live: a banned member and members of a deleted room are moved out', async ({
  browser,
}) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const room = `mod-${unique()}`;
  await createRoom(alice.page, room, '');
  const chatId = Number(alice.page.url().split('/').pop());

  const join = await bob.page.request.post(`/api/rooms/${chatId}/join`);
  expect(join.status()).toBe(200);
  await bob.page.getByTestId('rooms-public').getByText(room).click();
  await expect(bob.page.getByTestId('chat-title')).toContainText(room);
  const bobRow = alice.page.locator(`[data-testid="member"][data-username="${bob.name}"]`);
  await expect(bobRow).toBeVisible();

  // Promote: Alice sees the admin badge live.
  const bobId = await bob.page.request
    .get('/api/auth/me')
    .then(async (r) => (await r.json()).user.id as number);
  expect((await alice.page.request.put(`/api/rooms/${chatId}/admins/${bobId}`)).status()).toBe(204);
  await expect(bobRow.getByTestId('member-role')).toHaveText('admin');

  // Ban: Bob is moved out of the room with a notice; the room leaves his sidebar.
  const banned = await alice.page.request.post(`/api/rooms/${chatId}/bans`, { data: { userId: bobId } });
  expect(banned.status()).toBe(204);
  await expect(bob.page.getByTestId('notice')).toContainText('no longer have access');
  await expect(bob.page.getByTestId('chat-title')).toContainText('general');
  await expect(bob.page.getByTestId('rooms-public').getByText(room)).toHaveCount(0);
  await expect(bobRow).toHaveCount(0);

  // The room is still in the catalog, but Bob can't rejoin, and a direct link doesn't open it.
  await bob.page.getByRole('link', { name: 'Public Rooms' }).click();
  await bob.page.getByLabel('Search rooms').fill(room);
  await bob.page
    .getByTestId('catalog-room')
    .filter({ hasText: room })
    .getByRole('button', { name: 'Join' })
    .click();
  await expect(bob.page.getByRole('alert')).toHaveText('You are banned from this room');
  await expect(bob.page.getByTestId('rooms-public').getByText(room)).toHaveCount(0);
  await bob.page.goto(`/chats/${chatId}`);
  await expect(bob.page.getByTestId('chat-title')).toContainText('general');

  // Unban + rejoin, then Alice deletes the room: Bob is moved out again.
  expect((await alice.page.request.delete(`/api/rooms/${chatId}/bans/${bobId}`)).status()).toBe(204);
  expect((await bob.page.request.post(`/api/rooms/${chatId}/join`)).status()).toBe(200);
  await bob.page.getByTestId('rooms-public').getByText(room).click();
  await expect(bob.page.getByTestId('chat-title')).toContainText(room);
  expect((await alice.page.request.delete(`/api/rooms/${chatId}`)).status()).toBe(204);
  await expect(bob.page.getByTestId('chat-title')).toContainText('general');
  await expect(alice.page.getByTestId('chat-title')).toContainText('general');
});

test('private room: invite by username, invitee accepts live', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const carol = await newUser(browser);
  const room = `club-${unique()}`;
  await createRoom(alice.page, room, 'Members only', true);

  // Unknown usernames are rejected in the dialog; then Alice invites Bob and Carol.
  await alice.page.getByRole('button', { name: 'Invite user' }).click();
  const dialog = alice.page.getByRole('dialog', { name: `Invite to #${room}` });
  await dialog.getByLabel('Username').fill(`nobody-${unique()}`);
  await dialog.getByRole('button', { name: 'Send invite' }).click();
  await expect(dialog.getByText('No user with that username')).toBeVisible();
  for (const name of [bob.name, carol.name]) {
    await dialog.getByLabel('Username').fill(name);
    await dialog.getByRole('button', { name: 'Send invite' }).click();
    await expect(dialog.getByText(`Invitation sent to ${name}.`)).toBeVisible();
  }
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  // Bob gets a badge without reloading, opens Private Rooms and accepts.
  await expect(bob.page.getByTestId('invitation-count')).toHaveText('1');
  await bob.page.getByRole('link', { name: /Private Rooms/ }).click();
  const invitation = bob.page.getByTestId('invitation').filter({ hasText: room });
  await expect(invitation).toContainText(`Invited by ${alice.name}`);
  await invitation.getByRole('button', { name: 'Accept' }).click();
  await expect(bob.page.getByTestId('chat-title')).toContainText(room);
  await expect(bob.page.getByTestId('rooms-private').getByText(room)).toBeVisible();
  await expect(bob.page.getByTestId('invitation-count')).toHaveCount(0);
  await expect(alice.page.locator(`[data-testid="member"][data-username="${bob.name}"]`)).toBeVisible();

  // Carol declines; she doesn't become a member.
  await carol.page.getByRole('link', { name: /Private Rooms/ }).click();
  await carol.page
    .getByTestId('invitation')
    .filter({ hasText: room })
    .getByRole('button', { name: 'Decline' })
    .click();
  await expect(carol.page.getByText('No pending invitations.')).toBeVisible();
  await expect(carol.page.getByTestId('rooms-private')).toHaveCount(0);
});
