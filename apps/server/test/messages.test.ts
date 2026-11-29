import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  GENERAL_ROOM,
  MESSAGE_TEXT_MAX_BYTES,
  type Ack,
  type ChatListResponse,
  type HistoryResponse,
  type MessageDto,
} from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import { ChatQueue } from '../src/chat/messages.js';
import {
  connectSocket,
  createTestApp,
  createTestDb,
  listen,
  resetDb,
  signUp,
  type ClientSocket,
} from './helpers.js';

const db = createTestDb();
let app: FastifyInstance;
let url: string;
const sockets: ClientSocket[] = [];

beforeAll(async () => {
  app = await createTestApp(db);
  url = await listen(app);
});
beforeEach(() => resetDb(db));
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

function send(s: ClientSocket, chatId: number, text: string): Promise<Ack<MessageDto>> {
  return s.timeout(5000).emitWithAck('message:send', { chatId, text });
}

async function generalId(sid: string): Promise<number> {
  const res = await app.inject({ method: 'GET', url: '/api/chats', cookies: { [SESSION_COOKIE]: sid } });
  expect(res.statusCode).toBe(200);
  const chat = res.json<ChatListResponse>().chats.find((c) => c.name === GENERAL_ROOM);
  if (!chat) throw new Error('general room missing');
  return chat.id;
}

async function history(sid: string, chatId: number, query = ''): Promise<HistoryResponse> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatId}/messages${query}`,
    cookies: { [SESSION_COOKIE]: sid },
  });
  expect(res.statusCode).toBe(200);
  return res.json<HistoryResponse>();
}

function collect(s: ClientSocket, count: number): Promise<MessageDto[]> {
  const got: MessageDto[] = [];
  return new Promise((resolve) => {
    s.on('message:new', (m) => {
      got.push(m);
      if (got.length === count) resolve(got);
    });
  });
}

describe('global chat', () => {
  it('lists the general room for every signed-in user; 401 when signed out', async () => {
    const sid = await signUp(app, 'alice');
    expect(await generalId(sid)).toBeGreaterThan(0);
    const res = await app.inject({ method: 'GET', url: '/api/chats' });
    expect(res.statusCode).toBe(401);
  });

  it('delivers a message to every connected user, including the sender’s other tabs', async () => {
    const [sidA, sidB] = [await signUp(app, 'alice'), await signUp(app, 'bob')];
    const chatId = await generalId(sidA);
    const [a1, a2, b] = [await open(sidA), await open(sidA), await open(sidB)];
    const received = Promise.all([a1, a2, b].map((s) => collect(s, 1)));

    const res = await send(a1, chatId, 'Hello\nworld 👋');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({
      chatId,
      text: 'Hello\nworld 👋',
      author: { username: 'alice' },
      replyTo: null,
      editedAt: null,
    });
    for (const [m] of await received) expect(m).toEqual(res.data);
  });

  it('persists messages, so a user who was offline gets them from history', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const a = await open(sidA);
    for (const t of ['one', 'two', 'three']) expect((await send(a, chatId, t)).ok).toBe(true);

    const page = await history(sidB, chatId);
    expect(page.messages.map((m) => m.text)).toEqual(['one', 'two', 'three']);
    expect(page.hasMore).toBe(false);
  });

  it('rejects empty, whitespace-only and over-3-KB messages (measured in UTF-8 bytes)', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await generalId(sid);
    const s = await open(sid);

    expect(await send(s, chatId, '')).toEqual({ ok: false, error: 'Message is empty' });
    expect(await send(s, chatId, ' \n\t ')).toEqual({ ok: false, error: 'Message is empty' });
    // 1025 three-byte chars: under 3072 characters, but 3075 bytes.
    const tooBig = await send(s, chatId, '€'.repeat(1025));
    expect(tooBig.ok).toBe(false);
    expect((await send(s, chatId, 'a'.repeat(MESSAGE_TEXT_MAX_BYTES))).ok).toBe(true);
    expect(await db.message.count()).toBe(1);
  });

  it('rejects sending to and reading a chat the user has no access to', async () => {
    const sid = await signUp(app, 'alice');
    const other = await db.chat.create({
      data: { type: 'room', name: 'secret', nameKey: 'secret', visibility: 'private' },
    });
    const s = await open(sid);
    expect(await send(s, other.id, 'hi')).toEqual({ ok: false, error: 'Chat not found' });
    expect(await send(s, 999_999, 'hi')).toEqual({ ok: false, error: 'Chat not found' });

    for (const id of [other.id, 999_999, 'abc']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/chats/${id}/messages`,
        cookies: { [SESSION_COOKIE]: sid },
      });
      expect(res.statusCode).toBe(404);
    }
    expect(await db.message.count()).toBe(0);
  });

  it('broadcasts concurrent messages in id order', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const chatId = await generalId(sidA);
    const [a, b, watcher] = [await open(sidA), await open(sidB), await open(sidB)];
    const n = 40;
    const received = collect(watcher, n);

    const acks = await Promise.all(Array.from({ length: n }, (_, i) => send(i % 2 ? a : b, chatId, `m${i}`)));
    expect(acks.every((r) => r.ok)).toBe(true);
    const ids = (await received).map((m) => m.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
  });
});

describe('history pagination', () => {
  it('pages backwards with `before` and catches up with `after`', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await generalId(sid);
    const author = await db.user.findFirstOrThrow();
    await db.message.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({ chatId, authorId: author.id, text: `m${i}` })),
    });

    const newest = await history(sid, chatId);
    expect(newest.messages).toHaveLength(50);
    expect(newest.messages.at(0)?.text).toBe('m70');
    expect(newest.messages.at(-1)?.text).toBe('m119');
    expect(newest.hasMore).toBe(true);

    const older = await history(sid, chatId, `?before=${newest.messages[0]!.id}`);
    expect(older.messages.map((m) => m.text).slice(0, 2)).toEqual(['m20', 'm21']);
    expect(older.hasMore).toBe(true);
    const oldest = await history(sid, chatId, `?before=${older.messages[0]!.id}`);
    expect(oldest.messages).toHaveLength(20);
    expect(oldest.hasMore).toBe(false);

    const after = await history(sid, chatId, `?after=${newest.messages[44]!.id}&limit=3`);
    expect(after.messages.map((m) => m.text)).toEqual(['m115', 'm116', 'm117']);
    expect(after.hasMore).toBe(true);

    const bad = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId}/messages?before=1&after=1`,
      cookies: { [SESSION_COOKIE]: sid },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('pages through 10k+ messages with no gaps or repeats, skipping deleted ones', async () => {
    const sid = await signUp(app, 'alice');
    const chatId = await generalId(sid);
    const author = await db.user.findFirstOrThrow();
    const total = 10_500;
    await db.$executeRaw`
      INSERT INTO messages (chat_id, author_id, text, deleted_at)
      SELECT ${chatId}, ${author.id}, 'm' || g, CASE WHEN g % 97 = 0 THEN now() END
      FROM generate_series(0, ${total - 1}) g`;
    const expected = await db.message.count({ where: { chatId, deletedAt: null } });

    const seen: number[] = [];
    let page = await history(sid, chatId, '?limit=100');
    for (;;) {
      seen.unshift(...page.messages.map((m) => m.id));
      if (!page.hasMore) break;
      page = await history(sid, chatId, `?before=${page.messages[0]!.id}&limit=100`);
    }
    expect(seen).toHaveLength(expected);
    expect(seen.every((id, i) => i === 0 || id > seen[i - 1]!)).toBe(true);

    // The history query is served by the (chat_id, id) index, not a full scan + sort.
    await db.$executeRaw`ANALYZE messages`;
    const plan = await db.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN SELECT id FROM messages WHERE chat_id = $1 AND deleted_at IS NULL AND id < $2
       ORDER BY id DESC LIMIT 101`,
      chatId,
      seen[5000]!,
    );
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).toMatch(/Index Scan Backward/);
    expect(text).not.toMatch(/Sort/);
  });
});

describe('ChatQueue', () => {
  it('runs tasks for one chat in order and keeps going after a failure', async () => {
    const q = new ChatQueue();
    const log: string[] = [];
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const results = await Promise.allSettled([
      q.run(1, async () => {
        await delay(30);
        log.push('a');
      }),
      q.run(1, async () => {
        log.push('b');
        throw new Error('boom');
      }),
      q.run(1, async () => {
        log.push('c');
      }),
      q.run(2, async () => {
        log.push('other-chat');
      }),
    ]);
    expect(log).toEqual(['other-chat', 'a', 'b', 'c']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  });
});
