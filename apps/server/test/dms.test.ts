import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DM_FROZEN_TEXT,
  type Ack,
  type ChatListResponse,
  type ChatSummary,
  type HistoryResponse,
  type MessageDto,
} from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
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
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await new Promise((r) => setTimeout(r, 50));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const req = (sid: string, method: Method, path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });
const ask = (sid: string, username: string) => req(sid, 'POST', '/api/friends/requests', { username });
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;
const openDm = (sid: string, otherId: number) => req(sid, 'POST', `/api/dms/${otherId}`);
const chats = async (sid: string) => (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
const dmOf = async (sid: string) => (await chats(sid)).find((c) => c.type === 'dm');
const connect = async (sid: string) => {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
};
const send = (s: ClientSocket, chatId: number, text: string): Promise<Ack<MessageDto>> =>
  s.timeout(5000).emitWithAck('message:send', { chatId, text });

async function friends(): Promise<{ sidA: string; sidB: string; alice: number; bob: number }> {
  const sidA = await signUp(app, 'alice');
  const sidB = await signUp(app, 'bob');
  await ask(sidA, 'bob');
  await ask(sidB, 'alice');
  return { sidA, sidB, alice: await userId('alice'), bob: await userId('bob') };
}

describe('personal dialogs', () => {
  it('friends open one shared DM; both see it with the other as peer', async () => {
    const { sidA, sidB, alice, bob } = await friends();
    const res = await openDm(sidA, bob);
    expect(res.statusCode).toBe(200);
    const dm = res.json<ChatSummary>();
    expect(dm).toMatchObject({
      type: 'dm',
      name: null,
      visibility: null,
      role: 'member',
      dm: { peer: { id: bob, username: 'bob' }, frozen: null },
    });
    // Same chat from either side, and opening again doesn't create another.
    expect((await openDm(sidB, alice)).json<ChatSummary>()).toMatchObject({
      id: dm.id,
      dm: { peer: { id: alice, username: 'alice' }, frozen: null },
    });
    expect((await openDm(sidA, bob)).json<ChatSummary>().id).toBe(dm.id);
    expect(await db.chat.count({ where: { type: 'dm' } })).toBe(1);
    expect(await dmOf(sidB)).toMatchObject({ id: dm.id });
    // Rooms carry no DM info.
    expect((await chats(sidA)).find((c) => c.type === 'room')).toMatchObject({ dm: null });

    const members = (await req(sidA, 'GET', `/api/chats/${dm.id}/members`)).json<{ members: unknown[] }>();
    expect(members.members).toHaveLength(2);
  });

  it('only friends without a ban can start a DM', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const bob = await userId('bob');
    expect((await openDm(sidA, bob)).statusCode).toBe(403);
    expect((await openDm(sidA, await userId('alice'))).statusCode).toBe(400);
    expect((await openDm(sidA, 999999)).statusCode).toBe(404);
    expect((await openDm(sidA, 0)).statusCode).toBe(404);
    // A pending request isn't enough.
    await ask(sidA, 'bob');
    expect((await openDm(sidA, bob)).statusCode).toBe(403);
    await ask(sidB, 'alice');
    expect((await openDm(sidA, bob)).statusCode).toBe(200);
    expect(await db.chat.count({ where: { type: 'dm' } })).toBe(1);
  });

  it('a third user cannot read, post to, or join a DM', async () => {
    const { sidA, bob } = await friends();
    const dm = (await openDm(sidA, bob)).json<ChatSummary>();
    const sidC = await signUp(app, 'carol');
    expect((await req(sidC, 'GET', `/api/chats/${dm.id}/messages`)).statusCode).toBe(404);
    expect((await req(sidC, 'GET', `/api/chats/${dm.id}/members`)).statusCode).toBe(404);
    expect((await req(sidC, 'POST', `/api/rooms/${dm.id}/join`)).statusCode).toBe(404);
    const carol = await connect(sidC);
    expect(await send(carol, dm.id, 'hi')).toEqual({ ok: false, error: 'Chat not found' });
  });

  it('members cannot leave, rename or moderate a DM', async () => {
    const { sidA, bob } = await friends();
    const dm = (await openDm(sidA, bob)).json<ChatSummary>();
    expect((await req(sidA, 'POST', `/api/rooms/${dm.id}/leave`)).statusCode).toBe(404);
    expect((await req(sidA, 'POST', `/api/rooms/${dm.id}/join`)).statusCode).toBe(404);
    expect(
      (await req(sidA, 'POST', `/api/rooms/${dm.id}/invitations`, { username: 'carol' })).statusCode,
    ).toBe(404);
    expect((await req(sidA, 'POST', `/api/rooms/${dm.id}/bans`, { userId: bob })).statusCode).toBe(404);
    expect((await req(sidA, 'DELETE', `/api/rooms/${dm.id}`)).statusCode).toBe(404);
    expect(await db.chatMember.count({ where: { chatId: dm.id } })).toBe(2);
  });

  it('messages are delivered live to the other participant, also on a freshly opened DM', async () => {
    const { sidA, sidB, bob } = await friends();
    const aliceTab = await connect(sidA);
    const bobTab = await connect(sidB);
    // Bob's socket was already connected before the DM existed: it is subscribed when it's created.
    const changed = new Promise<void>((resolve) => bobTab.once('chats:changed', () => resolve()));
    const dm = (await openDm(sidA, bob)).json<ChatSummary>();
    await changed;
    const got = new Promise<MessageDto>((resolve) => bobTab.once('message:new', resolve));
    const res = await send(aliceTab, dm.id, 'hello bob');
    expect(res.ok).toBe(true);
    expect(await got).toMatchObject({ chatId: dm.id, text: 'hello bob', author: { username: 'alice' } });
  });

  it('a user ban freezes the DM both ways: history readable, sending refused, chats refreshed', async () => {
    const { sidA, sidB, alice, bob } = await friends();
    const dm = (await openDm(sidA, bob)).json<ChatSummary>();
    const aliceTab = await connect(sidA);
    const bobTab = await connect(sidB);
    expect((await send(bobTab, dm.id, 'before the ban')).ok).toBe(true);

    const refreshed = Promise.all(
      [aliceTab, bobTab].map((s) => new Promise<void>((resolve) => s.once('chats:changed', () => resolve()))),
    );
    expect((await req(sidA, 'PUT', `/api/user-bans/${bob}`)).statusCode).toBe(204);
    await refreshed;

    expect((await dmOf(sidA))?.dm).toEqual({ peer: { id: bob, username: 'bob' }, frozen: 'you_banned' });
    expect((await dmOf(sidB))?.dm).toEqual({ peer: { id: alice, username: 'alice' }, frozen: 'banned_you' });
    expect(await send(aliceTab, dm.id, 'x')).toEqual({ ok: false, error: DM_FROZEN_TEXT.you_banned });
    expect(await send(bobTab, dm.id, 'x')).toEqual({ ok: false, error: DM_FROZEN_TEXT.banned_you });

    // History stays readable for both, and the existing DM still opens.
    for (const sid of [sidA, sidB]) {
      const history = (await req(sid, 'GET', `/api/chats/${dm.id}/messages`)).json<HistoryResponse>();
      expect(history.messages.map((m) => m.text)).toEqual(['before the ban']);
    }
    expect((await openDm(sidB, alice)).json<ChatSummary>()).toMatchObject({ id: dm.id });

    // Lifting the ban doesn't restore the friendship, so the DM stays frozen.
    await req(sidA, 'DELETE', `/api/user-bans/${bob}`);
    expect((await dmOf(sidA))?.dm?.frozen).toBe('not_friends');
    expect((await send(aliceTab, dm.id, 'x')).ok).toBe(false);
    // Becoming friends again unfreezes the same DM.
    await ask(sidA, 'bob');
    await ask(sidB, 'alice');
    expect((await dmOf(sidA))?.dm?.frozen).toBeNull();
    expect((await send(aliceTab, dm.id, 'friends again')).ok).toBe(true);
    expect(await db.chat.count({ where: { type: 'dm' } })).toBe(1);
  });

  it('removing a friend freezes the DM', async () => {
    const { sidA, sidB, alice, bob } = await friends();
    const dm = (await openDm(sidA, bob)).json<ChatSummary>();
    const bobTab = await connect(sidB);
    const refreshed = new Promise<void>((resolve) => bobTab.once('chats:changed', () => resolve()));
    expect((await req(sidA, 'DELETE', `/api/friends/${bob}`)).statusCode).toBe(204);
    await refreshed;
    expect((await dmOf(sidB))?.dm?.frozen).toBe('not_friends');
    expect(await send(bobTab, dm.id, 'x')).toEqual({ ok: false, error: DM_FROZEN_TEXT.not_friends });
    expect((await openDm(sidB, alice)).statusCode).toBe(200);
  });
});
