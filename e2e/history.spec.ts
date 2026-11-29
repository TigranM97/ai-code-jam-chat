/// <reference lib="dom" /> -- the timing code below runs in the browser.
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import type { ChatSummary } from '@chat/shared';
import { testDatabaseUrl } from '../apps/server/test/prepare-db.js';

// §2.5.6, §3.2, §4.2: infinite scroll through a room with 10k+ messages.

const unique = () => `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const TOTAL = 10_000;

/** Inserts m0..m{TOTAL-1} straight into the e2e database, plus a final reply quoting m9000. */
async function seed(chatId: number, authorId: number) {
  const client = new pg.Client({ connectionString: testDatabaseUrl('chat_e2e') });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO messages (chat_id, author_id, text)
       SELECT $1, $2, 'm' || g FROM generate_series(0, $3::int - 1) g ORDER BY g`,
      [chatId, authorId, TOTAL],
    );
    await client.query(
      `INSERT INTO messages (chat_id, author_id, text, reply_to_id)
       SELECT $1, $2, 'reply-to-old', id FROM messages WHERE chat_id = $1 AND text = 'm9000'`,
      [chatId, authorId],
    );
  } finally {
    await client.end();
  }
}

const message = (page: Page, text: string) =>
  page
    .getByTestId('message')
    .filter({ has: page.locator('.message-text', { hasText: new RegExp(`^${text}$`) }) });

test('infinite scroll through 10k messages keeps the view in place', async ({ page }) => {
  test.setTimeout(120_000);
  const name = unique();
  const reg = await page.request.post('/api/auth/register', {
    data: { email: `${name}@example.com`, username: name, password: 'Secret-pass-1' },
  });
  expect(reg.status()).toBe(201);
  const me = (await reg.json()) as { user: { id: number } };
  const room = await page.request.post('/api/rooms', { data: { name: `history ${name}` } });
  expect(room.status()).toBe(201);
  const chat = (await room.json()) as ChatSummary;
  await seed(chat.id, me.user.id);

  await page.goto(`/chats/${chat.id}`);
  const list = page.getByTestId('messages');
  const edge = page.getByTestId('history-edge');
  // Opens at the newest message; only a page or two is rendered, not the whole history.
  await expect(message(page, 'reply-to-old')).toBeInViewport();
  await expect(edge).not.toContainText('Loading');
  const initial = await page.getByTestId('message').count();
  expect(initial).toBeLessThan(500);

  // Scrolling to the top loads the previous page; the message that was first stays in view.
  const firstText = await page.getByTestId('message').first().locator('.message-text').innerText();
  await list.evaluate((el) => (el.scrollTop = 0));
  await expect.poll(() => page.getByTestId('message').count()).toBeGreaterThan(initial);
  await expect(message(page, firstText)).toBeInViewport();

  // A quote of an unloaded message loads older pages until it is there, then jumps to it.
  await message(page, 'reply-to-old').scrollIntoViewIfNeeded();
  await message(page, 'reply-to-old').getByTestId('message-quote').click();
  await expect(message(page, 'm9000')).toBeInViewport();

  // Keep scrolling up to the very beginning, timing each page load (fetch + render) in the page.
  const timings: number[] = [];
  for (let i = 0; i < 200; i++) {
    if ((await edge.innerText()).includes('Beginning')) break;
    timings.push(
      await list.evaluate(
        (el) =>
          new Promise<number>((resolve) => {
            const start = performance.now();
            const before = el.childElementCount;
            const done = (ms: number) => {
              obs.disconnect();
              clearTimeout(timer);
              resolve(ms);
            };
            const obs = new MutationObserver(() => {
              if (el.childElementCount > before) requestAnimationFrame(() => done(performance.now() - start));
            });
            const timer = setTimeout(() => done(Infinity), 5000);
            obs.observe(el, { childList: true });
            el.scrollTop = 0;
          }),
      ),
    );
  }
  // ~40 ms at first, ~150 ms with 10k messages rendered (local run); a generous bound here.
  expect(Math.max(...timings)).toBeLessThan(1000);
  await expect(edge).toHaveText('Beginning of the conversation');
  // The last page was prepended above the view (which stays put); the top is the first message.
  await list.evaluate((el) => (el.scrollTop = 0));
  await expect(message(page, 'm0')).toBeInViewport();
  await expect(page.getByTestId('message')).toHaveCount(TOTAL + 1);

  // New messages still arrive at the bottom.
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  // A CSS locator: getByLabel computes accessible names for all 10k messages (~40 s).
  const box = page.locator('textarea[aria-label="Message"]');
  await box.fill('after scrolling');
  await box.press('Enter');
  await expect(message(page, 'after scrolling')).toBeInViewport();
});
