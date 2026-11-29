import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  ChatListResponse,
  ChatSummary,
  MessageDto,
  PresenceUpdate,
  RoomCatalogResponse,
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

const req = (sid: string, method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });

async function createRoom(sid: string, payload: object): Promise<ChatSummary> {
  const res = await req(sid, 'POST', '/api/rooms', payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json<ChatSummary>();
}

async function catalog(sid: string, q = ''): Promise<RoomCatalogResponse> {
  const res = await req(sid, 'GET', `/api/rooms?q=${encodeURIComponent(q)}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<RoomCatalogResponse>();
}

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

const next = <T>(s: ClientSocket, event: 'chats:changed' | 'presence:update' | 'message:new') =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 2_000);
    s.once(event, ((arg: T) => {
      clearTimeout(timer);
      resolve(arg);
    }) as never);
  });

describe('create room', () => {
  it('creates a room owned by the creator and lists it in their chats', async () => {
    const sid = await signUp(app, 'alice');
    const room = await createRoom(sid, { name: '  Engineering ', description: 'Builds things' });
    expect(room).toMatchObject({
      type: 'room',
      name: 'Engineering',
      description: 'Builds things',
      visibility: 'public',
      role: 'owner',
    });
    const chats = (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
    expect(chats.map((c) => c.name)).toEqual(['general', 'Engineering']);
    const alice = await db.user.findUniqueOrThrow({ where: { username: 'alice' } });
    expect(await db.chat.findUniqueOrThrow({ where: { id: room.id } })).toMatchObject({
      ownerId: alice.id,
    });
  });

  it('room names are unique case-insensitively (including `general`)', async () => {
    const sid = await signUp(app, 'alice');
    await createRoom(sid, { name: 'Lobby' });
    for (const name of ['lobby', 'LOBBY', 'General']) {
      const res = await req(sid, 'POST', '/api/rooms', { name });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ fields: { name: 'Room name is taken' } });
    }
  });

  it('validates name, description and visibility', async () => {
    const sid = await signUp(app, 'alice');
    for (const payload of [
      {},
      { name: 'x' },
      { name: 'a'.repeat(41) },
      { name: '#hash' },
      { name: 'ok name', description: 'd'.repeat(501) },
      { name: 'ok name', visibility: 'secret' },
    ]) {
      const res = await req(sid, 'POST', '/api/rooms', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await createRoom(sid, { name: 'Café-2.0_x' })).toMatchObject({ name: 'Café-2.0_x' });
  });

  it('requires sign-in', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: 'Lobby' } });
    expect(res.statusCode).toBe(401);
  });

  it("subscribes the creator's open sockets to the new room right away", async () => {
    const sid = await signUp(app, 'alice');
    const tab = await open(sid);
    const changed = next(tab, 'chats:changed');
    const room = await createRoom(sid, { name: 'Lobby' });
    await changed;

    const incoming = next<MessageDto>(tab, 'message:new');
    const ack = await tab.timeout(2_000).emitWithAck('message:send', { chatId: room.id, text: 'hi' });
    expect(ack.ok).toBe(true);
    expect(await incoming).toMatchObject({ chatId: room.id, text: 'hi' });
  });
});

describe('room settings', () => {
  it('the owner edits name, description and visibility; members are told to refresh', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, { name: 'Lobby' });
    const bob = await db.user.findUniqueOrThrow({ where: { username: 'bob' } });
    await db.chatMember.create({ data: { chatId: room.id, userId: bob.id } });
    const bobTab = await open(sidB);

    const changed = next(bobTab, 'chats:changed');
    const res = await req(sidA, 'PATCH', `/api/rooms/${room.id}`, {
      name: 'Hall',
      description: 'New',
      visibility: 'private',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Hall', description: 'New', visibility: 'private' });
    await changed;

    const bobChats = (await req(sidB, 'GET', '/api/chats')).json<ChatListResponse>().chats;
    expect(bobChats.find((c) => c.id === room.id)).toMatchObject({ name: 'Hall', role: 'member' });
  });

  it('only the owner may edit; non-members get 404; renames keep names unique', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    const room = await createRoom(sidA, { name: 'Lobby' });
    await createRoom(sidA, { name: 'Other' });
    const bob = await db.user.findUniqueOrThrow({ where: { username: 'bob' } });
    await db.chatMember.create({ data: { chatId: room.id, userId: bob.id, role: 'admin' } });

    expect((await req(sidB, 'PATCH', `/api/rooms/${room.id}`, { name: 'Mine' })).statusCode).toBe(403);
    expect((await req(sidC, 'PATCH', `/api/rooms/${room.id}`, { name: 'Mine' })).statusCode).toBe(404);
    expect((await req(sidA, 'PATCH', `/api/rooms/abc`, { name: 'Mine' })).statusCode).toBe(404);
    expect((await req(sidA, 'PATCH', `/api/rooms/${room.id}`, {})).statusCode).toBe(400);
    expect((await req(sidA, 'PATCH', `/api/rooms/${room.id}`, { name: 'other' })).statusCode).toBe(409);
    // Changing only the case of its own name is fine.
    const res = await req(sidA, 'PATCH', `/api/rooms/${room.id}`, { name: 'LOBBY' });
    expect(res.json()).toMatchObject({ name: 'LOBBY' });
  });

  it('the ownerless `general` room cannot be edited', async () => {
    const sid = await signUp(app, 'alice');
    const general = (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats[0]!;
    expect((await req(sid, 'PATCH', `/api/rooms/${general.id}`, { name: 'x2' })).statusCode).toBe(403);
  });
});

describe('public catalog', () => {
  it('lists public rooms with member counts and whether I joined; hides private rooms', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await createRoom(sidA, { name: 'Lobby', description: 'Chit-chat' });
    await createRoom(sidA, { name: 'Secret', visibility: 'private' });
    await createRoom(sidB, { name: 'Books' });

    const list = await catalog(sidA);
    expect(list.hasMore).toBe(false);
    // general has 2 members, so it comes first; then by name.
    expect(list.rooms).toEqual([
      { id: expect.any(Number), name: 'general', description: '', memberCount: 2, joined: true },
      { id: expect.any(Number), name: 'Books', description: '', memberCount: 1, joined: false },
      { id: expect.any(Number), name: 'Lobby', description: 'Chit-chat', memberCount: 1, joined: true },
    ]);
  });

  it('searches name and description case-insensitively, wildcards literally', async () => {
    const sid = await signUp(app, 'alice');
    await createRoom(sid, { name: 'Lobby', description: 'Chit-chat' });
    await createRoom(sid, { name: 'Sales', description: '50% off' });
    await createRoom(sid, { name: 'a_b' });
    await createRoom(sid, { name: 'axb' });

    const names = async (q: string) => (await catalog(sid, q)).rooms.map((r) => r.name);
    expect(await names('LOB')).toEqual(['Lobby']);
    expect(await names('chit')).toEqual(['Lobby']);
    expect(await names('50%')).toEqual(['Sales']);
    expect(await names('a_b')).toEqual(['a_b']);
    expect(await names('nothing')).toEqual([]);
  });

  it('a room turned private disappears from the catalog', async () => {
    const sid = await signUp(app, 'alice');
    const room = await createRoom(sid, { name: 'Lobby' });
    expect((await catalog(sid, 'lobby')).rooms).toHaveLength(1);
    await req(sid, 'PATCH', `/api/rooms/${room.id}`, { visibility: 'private' });
    expect((await catalog(sid, 'lobby')).rooms).toHaveLength(0);
  });
});

describe('presence audience follows membership', () => {
  it('members of a newly created room hear presence changes of its creator', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    // Take bob out of `general` so the only shared chat is the new room.
    const bob = await db.user.findUniqueOrThrow({ where: { username: 'bob' } });
    const alice = await db.user.findUniqueOrThrow({ where: { username: 'alice' } });
    await db.chatMember.deleteMany({ where: { userId: bob.id } });

    const aliceTab = await open(sidA);
    const room = await createRoom(sidA, { name: 'Lobby' });
    await db.chatMember.create({ data: { chatId: room.id, userId: bob.id } });
    const bobTab = await open(sidB);

    const offline = next<PresenceUpdate>(bobTab, 'presence:update');
    aliceTab.disconnect();
    expect(await offline).toEqual({ userId: alice.id, status: 'offline' });
  });
});
