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

const contact = (page: Page, username: string) =>
  page.getByTestId('contact').and(page.locator(`[data-username="${username}"]`));

const messages = (page: Page) => page.getByTestId('message');

test('friends chat in a DM; a user ban freezes it for both sides', async ({ browser }) => {
  const alice = await newUser(browser);
  const bob = await newUser(browser);
  for (const [who, other] of [
    [alice, bob],
    [bob, alice],
  ] as const) {
    const res = await who.page.request.post('/api/friends/requests', { data: { username: other.name } });
    expect(res.ok()).toBe(true);
  }

  // Alice opens the DM from her sidebar contacts and writes first.
  await contact(alice.page, bob.name).click();
  await expect(alice.page.getByTestId('chat-title')).toContainText(`@ ${bob.name}`);
  await alice.page.getByLabel('Message').fill('hi bob');
  await alice.page.getByLabel('Message').press('Enter');
  await expect(messages(alice.page)).toHaveText([/hi bob/]);

  // Bob opens it from Contacts → Message, and replies; Alice gets it live.
  await bob.page.getByRole('link', { name: /^Contacts/ }).click();
  await bob.page.getByTestId('friend').getByRole('button', { name: 'Message' }).click();
  await expect(bob.page.getByTestId('chat-title')).toContainText(`@ ${alice.name}`);
  await expect(messages(bob.page)).toHaveText([/hi bob/]);
  await bob.page.getByLabel('Message').fill('hey alice');
  await bob.page.getByLabel('Message').press('Enter');
  await expect(messages(alice.page)).toHaveText([/hi bob/, /hey alice/]);

  // Bob bans Alice (from another tab): both views freeze live, history stays.
  const bobTab2 = await bob.page.context().newPage();
  await bobTab2.goto('/contacts');
  await bobTab2.getByTestId('friend').getByRole('button', { name: 'Ban' }).click();
  await bobTab2
    .getByRole('dialog', { name: `Ban ${alice.name}?` })
    .getByRole('button', { name: 'Ban user' })
    .click();

  await expect(alice.page.getByTestId('dm-frozen')).toContainText('blocked contact with you');
  await expect(alice.page.getByLabel('Message')).toBeDisabled();
  await expect(messages(alice.page)).toHaveText([/hi bob/, /hey alice/]);
  await expect(bob.page.getByTestId('dm-frozen')).toContainText('You banned this user');
  await expect(bob.page.getByLabel('Message')).toBeDisabled();

  // The frozen DM stays in both sidebars, marked read-only.
  await expect(contact(alice.page, bob.name)).toContainText('read-only');
  await expect(contact(bob.page, alice.name)).toContainText('read-only');
});
