import { defineConfig, devices } from '@playwright/test';

const PORT = 3100;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Builds web + server, resets the e2e database, starts the production bundle.
    command: 'npm run build && npx tsx e2e/serve.ts',
    url: `http://localhost:${PORT}/api/health`,
    // XMPP on its own ports, so it doesn't clash with a running dev server or container.
    env: {
      PORT: String(PORT),
      XMPP_DOMAIN: 'e2e.test',
      XMPP_C2S_PORT: '5322',
      XMPP_S2S_PORT: 'off',
      ADMIN_USERNAMES: 'e2e_admin',
    },
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
  },
});
