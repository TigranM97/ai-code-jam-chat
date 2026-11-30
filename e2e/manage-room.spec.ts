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

async function acceptInvitation(page: Page, chatId: number) {
  const list = (await (await page.request.get('/api/invitations')).json()) as {
    invitations: { id: number; room: { id: number } }[];
  };
  const inv = list.invitations.find((i) => i.room.id === chatId);
  expect(inv).toBeDefined();
  expect((await page.request.post(`/api/invitations/${inv!.id}/accept`)).ok()).toBe(true);
}

const memberRow = (dialog: ReturnType<Page['getByRole']>, username: string) =>
  dialog.getByTestId('manage-member').and(dialog.locator(`[data-username="${username}"]`));

test('manage room: invite, admins, ban/unban, remove, settings, delete', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  const carol = await newUser(browser);
  const room = `team-${unique()}`;
  const created = await alice.page.request.post('/api/rooms', {
    data: { name: room, visibility: 'private' },
  });
  const chatId = ((await created.json()) as { id: number }).id;
  await alice.page.goto(`/chats/${chatId}`);

  // Invitations tab: invite Bob and Carol; they accept.
  await alice.page.getByRole('button', { name: 'Manage room' }).click();
  const dialog = alice.page.getByRole('dialog', { name: `Manage room: #${room}` });
  await dialog.getByRole('tab', { name: 'Invitations' }).click();
  for (const name of [bob.name, carol.name]) {
    await dialog.getByLabel('Username').fill(name);
    await dialog.getByRole('button', { name: 'Send invite' }).click();
    await expect(dialog.getByText(`Invitation sent to ${name}.`)).toBeVisible();
  }
  await acceptInvitation(bob.page, chatId);
  await acceptInvitation(carol.page, chatId);

  // Members tab: live table, search, owner row has no actions; make Bob an admin.
  await dialog.getByRole('tab', { name: 'Members' }).click();
  await expect(dialog.getByTestId('manage-member')).toHaveCount(3);
  await expect(memberRow(dialog, alice.name).getByRole('button')).toHaveCount(0);
  await dialog.getByLabel('Search member').fill(carol.name);
  await expect(dialog.getByTestId('manage-member')).toHaveCount(1);
  await dialog.getByLabel('Search member').fill('');
  await memberRow(dialog, bob.name).getByRole('button', { name: 'Make admin' }).click();
  await expect(memberRow(dialog, bob.name)).toContainText('Admin');
  // "Remove from room" is offered for members only (admins are demoted first).
  await expect(memberRow(dialog, carol.name).getByRole('button', { name: 'Remove from room' })).toBeVisible();
  await expect(memberRow(dialog, bob.name).getByRole('button', { name: 'Remove from room' })).toHaveCount(0);
  await dialog.getByRole('tab', { name: 'Admins' }).click();
  await expect(dialog.getByTestId('manage-admins')).toContainText('owner, cannot lose admin rights');
  await expect(dialog.getByTestId('manage-admins').locator(`[data-username="${bob.name}"]`)).toBeVisible();

  // Bob (admin) can ban Carol but not the owner, and can't change settings.
  await bob.page.goto(`/chats/${chatId}`);
  await bob.page.getByRole('button', { name: 'Manage room' }).click();
  const bobDialog = bob.page.getByRole('dialog', { name: `Manage room: #${room}` });
  await expect(memberRow(bobDialog, alice.name).getByRole('button')).toHaveCount(0);
  await bobDialog.getByRole('tab', { name: 'Settings' }).click();
  await expect(bobDialog.getByText('Only the room owner can change the settings')).toBeVisible();
  await bobDialog.getByRole('tab', { name: 'Members' }).click();
  await carol.page.goto(`/chats/${chatId}`);
  await memberRow(bobDialog, carol.name).getByRole('button', { name: 'Ban' }).click();
  await bobDialog.getByRole('button', { name: 'Ban user' }).click();
  await expect(memberRow(bobDialog, carol.name)).toHaveCount(0);
  await expect(carol.page.getByTestId('notice')).toContainText('no longer have access');

  // Alice's Banned users tab shows who banned Carol; she unbans her.
  await dialog.getByRole('tab', { name: 'Banned users' }).click();
  const ban = dialog.getByTestId('manage-ban').and(dialog.locator(`[data-username="${carol.name}"]`));
  await expect(ban).toContainText(bob.name);
  await ban.getByRole('button', { name: 'Unban' }).click();
  await expect(dialog.getByText('Nobody is banned from this room.')).toBeVisible();

  // Removing Bob's admin rights closes his dialog and hides his Manage room button.
  await dialog.getByRole('tab', { name: 'Admins' }).click();
  await dialog
    .getByTestId('manage-admins')
    .locator(`[data-username="${bob.name}"]`)
    .getByRole('button', { name: 'Remove admin' })
    .click();
  await expect(bobDialog).toBeHidden();
  await expect(bob.page.getByRole('button', { name: 'Manage room' })).toHaveCount(0);

  // Members tab: removing Bob (now a member) is a ban (§2.4.8): he is moved out and listed as banned.
  await dialog.getByRole('tab', { name: 'Members' }).click();
  await memberRow(dialog, bob.name).getByRole('button', { name: 'Remove from room' }).click();
  await expect(dialog.getByText('Removal counts as a ban')).toBeVisible();
  await dialog.locator('.confirm-bar').getByRole('button', { name: 'Remove from room' }).click();
  await expect(memberRow(dialog, bob.name)).toHaveCount(0);
  await expect(bob.page.getByTestId('notice')).toContainText('no longer have access');
  await dialog.getByRole('tab', { name: 'Banned users' }).click();
  await expect(
    dialog.getByTestId('manage-ban').and(dialog.locator(`[data-username="${bob.name}"]`)),
  ).toContainText(alice.name);

  // Settings tab: delete the room. Alice lands in general without a notice.
  await dialog.getByRole('tab', { name: 'Settings' }).click();
  await dialog.getByRole('button', { name: 'Delete room' }).click();
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await expect(alice.page.getByTestId('chat-title')).toContainText('general');
  await expect(alice.page.getByTestId('notice')).toHaveCount(0);
});
