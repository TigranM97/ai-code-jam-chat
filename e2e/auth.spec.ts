import { expect, test } from '@playwright/test';

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

test('register → sign out → sign in → sign out', async ({ page }) => {
  const name = unique();
  const email = `${name}@example.com`;
  const password = 'Secret-pass-1';

  await page.goto('/login');
  await page.getByRole('link', { name: 'Register' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();

  await expect(page.getByTestId('current-user')).toHaveText(name);
  await expect(page.getByTestId('connection-status')).toHaveText('Connected');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

  // Wrong password shows an error and stays on the page.
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('wrong-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Invalid email or password');

  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByTestId('current-user')).toHaveText(name);

  // Session survives a reload.
  await page.reload();
  await expect(page.getByTestId('current-user')).toHaveText(name);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login$/);
});

test('register form shows the password checklist and blocks weak passwords', async ({ page }) => {
  await page.goto('/register');
  const rules = page.getByRole('list', { name: 'Password requirements' });
  const met = (rule: string) => rules.locator(`li[data-rule="${rule}"]`);

  await page.getByLabel('Password', { exact: true }).fill('abc');
  await expect(met('lower')).toHaveClass('ok');
  await expect(met('upper')).not.toHaveClass('ok');
  await expect(met('length')).not.toHaveClass('ok');

  const name = unique();
  await page.getByLabel('Email').fill(`${name}@example.com`);
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Confirm password').fill('abc');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(/^Password needs:/)).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);

  await page.getByLabel('Password', { exact: true }).fill('Strong-pass-9');
  for (const rule of ['length', 'lower', 'upper', 'digit', 'symbol']) {
    await expect(met(rule)).toHaveClass('ok');
  }
});

test('registration rejects a taken username', async ({ page, request }) => {
  const name = unique();
  const res = await request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
  });
  expect(res.status()).toBe(201);

  await page.context().clearCookies();
  await page.goto('/register');
  await page.getByLabel('Email').fill(`other-${name}@example.com`);
  await page.getByLabel('Username').fill(name.toUpperCase());
  await page.getByLabel('Password', { exact: true }).fill('Secret-pass-1');
  await page.getByLabel('Confirm password').fill('Secret-pass-1');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Username is already taken')).toBeVisible();
});
