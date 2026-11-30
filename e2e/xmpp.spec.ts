import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { client, xml } from '@xmpp/client';

// The E2E server runs XMPP as e2e.test on port 5322 with ADMIN_USERNAMES=e2e_admin (see
// playwright.config.ts).
const XMPP_PORT = 5322;
const DOMAIN = 'e2e.test';
const PASSWORD = 'Secret-pass-1';
const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

async function signedIn(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const reg = await context.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: PASSWORD },
  });
  if (!reg.ok()) {
    const login = await context.request.post('/api/auth/login', {
      data: { email: `${name}@example.com`, password: PASSWORD },
    });
    expect(login.ok()).toBe(true);
  }
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');
  return page;
}

test('admin sees XMPP client connections live; other users have no XMPP admin page', async ({ browser }) => {
  const user = unique();
  const userPage = await signedIn(browser, user);
  await userPage.getByRole('button', { name: /^Profile:/ }).click();
  await expect(userPage.getByRole('link', { name: 'Account & password' })).toBeVisible();
  await expect(userPage.getByRole('link', { name: 'XMPP admin' })).toHaveCount(0);
  await userPage.goto('/admin/xmpp');
  await expect(userPage.getByRole('alert')).toHaveText('Only admins can see this page.');

  const admin = await signedIn(browser, 'e2e_admin');
  await admin.getByRole('button', { name: /^Profile:/ }).click();
  await admin.getByRole('link', { name: 'XMPP admin' }).click();
  await expect(admin.getByRole('heading', { name: 'XMPP server' })).toBeVisible();
  await expect(admin.getByText(`username@${DOMAIN}`)).toBeVisible();
  await expect(admin.getByText('No Jabber clients are connected.')).toBeVisible();
  await expect(admin.getByRole('img', { name: /Federation messages per minute/ })).toBeVisible();

  // A real Jabber client (xmpp.js over STARTTLS; the E2E certificate is self-signed).
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const xmpp = client({
    service: `xmpp://127.0.0.1:${XMPP_PORT}`,
    domain: DOMAIN,
    username: user,
    password: PASSWORD,
    resource: 'e2e',
  });
  xmpp.on('error', () => undefined);
  xmpp.reconnect.stop();
  await xmpp.start();
  try {
    await xmpp.send(xml('presence'));
    const row = admin
      .getByTestId('xmpp-clients')
      .getByRole('row', { name: new RegExp(`${user}@${DOMAIN}/e2e`) });
    await expect(row).toContainText('online');
    await expect(row).toContainText('available');
    await expect(row).toContainText('TLS');
  } finally {
    await xmpp.stop();
  }
  await expect(admin.getByText('No Jabber clients are connected.')).toBeVisible();
});
