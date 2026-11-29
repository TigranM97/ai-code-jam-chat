import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { io as connect } from 'socket.io-client';
import type { ChatMembersResponse, PresenceHandshake, PresenceUpdate } from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import { generalChatId } from '../src/chat/access.js';
import { createTestApp, createTestDb, listen, resetDb, signUp, type ClientSocket } from './helpers.js';

const db = createTestDb();
let app: FastifyInstance;
let url: string;
const sockets: ClientSocket[] = [];

beforeAll(async () => {
  app = await createTestApp(db);
  url = await listen(app);
});
beforeEach(() => resetDb(db));
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  // Let the server process the disconnects so presence doesn't leak into the next test.
  await new Promise((r) => setTimeout(r, 50));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

async function open(sid: string, auth: PresenceHandshake = {}): Promise<ClientSocket> {
  const s: ClientSocket = connect(url, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { cookie: `${SESSION_COOKIE}=${sid}` },
    auth: { ...auth },
  });
  sockets.push(s);
  await new Promise<void>((resolve, reject) => {
    s.once('connect', resolve);
    s.once('connect_error', reject);
  });
  return s;
}

/** Resolves with the next presence update about `userId` seen by `s`. */
function nextUpdate(s: ClientSocket, userId: number): Promise<PresenceUpdate> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no presence update')), 2_000);
    const on = (u: PresenceUpdate) => {
      if (u.userId !== userId) return;
      clearTimeout(timer);
      s.off('presence:update', on);
      resolve(u);
    };
    s.on('presence:update', on);
  });
}

async function userId(username: string): Promise<number> {
  return (await db.user.findUniqueOrThrow({ where: { username } })).id;
}

async function members(sid: string): Promise<Record<string, string>> {
  const chatId = await generalChatId(db);
  const res = await app.inject({
    method: 'GET',
    url: `/api/chats/${chatId}/members`,
    cookies: { [SESSION_COOKIE]: sid },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json<ChatMembersResponse>();
  return Object.fromEntries(body.members.map((m) => [m.username, m.status]));
}

describe('presence over Socket.IO', () => {
  it('broadcasts online/offline to co-members and keeps a user online across tabs', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const bobId = await userId('bob');
    const alice = await open(sidA);
    expect(await members(sidA)).toEqual({ alice: 'online', bob: 'offline' });

    const online = nextUpdate(alice, bobId);
    const tab1 = await open(sidB);
    expect(await online).toEqual({ userId: bobId, status: 'online' });

    const tab2 = await open(sidB);
    tab1.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect(await members(sidA)).toMatchObject({ bob: 'online' }); // one tab still open

    const offline = nextUpdate(alice, bobId);
    tab2.disconnect();
    expect(await offline).toEqual({ userId: bobId, status: 'offline' });
    expect(await members(sidA)).toMatchObject({ bob: 'offline' });
  });

  it('a tab that connects idle is AFK; activity brings the user back online', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const bobId = await userId('bob');
    const alice = await open(sidA);

    const afk = nextUpdate(alice, bobId);
    const bob = await open(sidB, { idleMs: 5 * 60_000 });
    expect(await afk).toEqual({ userId: bobId, status: 'afk' });
    expect(await members(sidA)).toMatchObject({ bob: 'afk' });

    const back = nextUpdate(alice, bobId);
    bob.emit('presence:activity');
    expect(await back).toEqual({ userId: bobId, status: 'online' });
  });

  it('ignores a bogus idle value in the handshake', async () => {
    const sid = await signUp(app, 'alice');
    await open(sid, { idleMs: 'soon' as unknown as number });
    expect(await members(sid)).toEqual({ alice: 'online' });
  });

  it('members endpoint requires access', async () => {
    const chatId = await generalChatId(db);
    const anon = await app.inject({ method: 'GET', url: `/api/chats/${chatId}/members` });
    expect(anon.statusCode).toBe(401);
    const sid = await signUp(app, 'alice');
    const other = await app.inject({
      method: 'GET',
      url: `/api/chats/${chatId + 999}/members`,
      cookies: { [SESSION_COOKIE]: sid },
    });
    expect(other.statusCode).toBe(404);
  });
});
