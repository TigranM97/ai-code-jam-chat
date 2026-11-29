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

test('friend request from the member list, accept, live presence, remove', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);

  // Alice adds Bob from the `general` member list, with a note.
  const bobRow = alice.page.getByTestId('member').and(alice.page.locator(`[data-username="${bob.name}"]`));
  await bobRow.getByRole('button', { name: `Add ${bob.name} as friend` }).click();
  const dialog = alice.page.getByRole('dialog', { name: `Add ${bob.name} as a friend` });
  await dialog.getByLabel('Message (optional)').fill('hi from general');
  await dialog.getByRole('button', { name: 'Send request' }).click();
  await expect(dialog.getByRole('status')).toHaveText(`Friend request sent to ${bob.name}.`);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  // Pending now, so no more "Add friend" for Bob.
  await expect(bobRow.getByRole('button', { name: /as friend/ })).toHaveCount(0);

  // Bob gets a live badge and accepts from Contacts.
  await expect(bob.page.getByTestId('friend-request-count')).toHaveText('1');
  await bob.page.getByRole('link', { name: /^Contacts/ }).click();
  const request = bob.page.getByTestId('incoming-request');
  await expect(request).toContainText(alice.name);
  await expect(request).toContainText('hi from general');
  await request.getByRole('button', { name: 'Accept' }).click();
  await expect(bob.page.getByTestId('friend-request-count')).toHaveCount(0);
  await expect(bob.page.getByTestId('friend')).toHaveAttribute('data-username', alice.name);
  await expect(bob.page.getByTestId('friend')).toHaveAttribute('data-status', 'online');

  // Alice sees Bob in her contacts, and his presence live.
  await alice.page.getByRole('link', { name: /^Contacts/ }).click();
  const friend = alice.page.getByTestId('friend');
  await expect(friend).toHaveAttribute('data-username', bob.name);
  await expect(friend).toHaveAttribute('data-status', 'online');
  await bob.page.context().close();
  await expect(friend).toHaveAttribute('data-status', 'offline', { timeout: 3_000 });

  // Removing the friend.
  await friend.getByRole('button', { name: 'Remove' }).click();
  await alice.page
    .getByRole('dialog', { name: `Remove ${bob.name}?` })
    .getByRole('button', { name: 'Remove friend' })
    .click();
  await expect(alice.page.getByTestId('friend')).toHaveCount(0);
  await expect(alice.page.getByText('No friends yet.')).toBeVisible();
});

test('add by username: errors, decline and cancel', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  await alice.page.getByRole('link', { name: /^Contacts/ }).click();
  const form = alice.page.getByTestId('friend-request-form');

  await form.getByLabel('Username').fill('no-such-user-xyz');
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(form.getByText('No user with that username')).toBeVisible();

  await form.getByLabel('Username').fill(bob.name);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(form.getByRole('status')).toHaveText(`Friend request sent to ${bob.name}.`);
  const outgoing = alice.page.getByTestId('outgoing-request');
  await expect(outgoing).toContainText(bob.name);

  // Bob declines: it disappears from Alice's sent list live.
  await bob.page.getByRole('link', { name: /^Contacts/ }).click();
  await bob.page.getByTestId('incoming-request').getByRole('button', { name: 'Decline' }).click();
  await expect(outgoing).toHaveCount(0);

  // Alice sends again and cancels it: Bob's incoming list empties live.
  await form.getByLabel('Username').fill(bob.name);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(bob.page.getByTestId('incoming-request')).toHaveCount(1);
  await outgoing.getByRole('button', { name: 'Cancel' }).click();
  await expect(bob.page.getByTestId('incoming-request')).toHaveCount(0);
});

test('banning a friend ends the friendship and blocks requests until unbanned', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  // Become friends via the API (mutual requests).
  for (const [who, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    const res = await who.page.request.post('/api/friends/requests', { data: { username: other.name } });
    expect(res.ok()).toBe(true);
  }
  await alice.page.getByRole('link', { name: /^Contacts/ }).click();
  await bob.page.getByRole('link', { name: /^Contacts/ }).click();
  await expect(bob.page.getByTestId('friend')).toHaveAttribute('data-username', alice.name);

  // Alice bans Bob: he disappears from both friend lists live and shows up in her ban list.
  await alice.page.getByTestId('friend').getByRole('button', { name: 'Ban' }).click();
  await alice.page
    .getByRole('dialog', { name: `Ban ${bob.name}?` })
    .getByRole('button', { name: 'Ban user' })
    .click();
  await expect(alice.page.getByTestId('friend')).toHaveCount(0);
  await expect(bob.page.getByTestId('friend')).toHaveCount(0);
  await expect(alice.page.getByTestId('user-ban')).toHaveAttribute('data-username', bob.name);

  // Bob can't send Alice a friend request.
  const form = bob.page.getByTestId('friend-request-form');
  await form.getByLabel('Username').fill(alice.name);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(form.getByText("You can't send a friend request to this user")).toBeVisible();

  // After Alice lifts the ban, Bob's request goes through.
  await alice.page.getByTestId('user-ban').getByRole('button', { name: 'Unban' }).click();
  await expect(alice.page.getByTestId('user-ban')).toHaveCount(0);
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(form.getByRole('status')).toHaveText(`Friend request sent to ${alice.name}.`);
  await expect(alice.page.getByTestId('incoming-request')).toContainText(bob.name);
});
