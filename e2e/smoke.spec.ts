import { expect, test } from '@playwright/test';

test('app loads and reaches the server', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Chat' })).toBeVisible();
  await expect(page.getByTestId('server-status')).toHaveText('Server: ok');
});

test('client-side routes fall back to the SPA', async ({ page }) => {
  const res = await page.goto('/some/deep/link');
  expect(res?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Chat' })).toBeVisible();
});
