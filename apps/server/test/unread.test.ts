import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  GENERAL_ROOM,
  UNREAD_CAP,
  type Ack,
  type ChatListResponse,
  type ChatSummary,
  type MessageDto,
  type UnreadEvent,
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

// §2.7: unread indicators per room / DM, cleared when the chat is read.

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
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;
const chats = async (sid: string) => (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
const chatOf = async (sid: string, chatId: number) => (await chats(sid)).find((c) => c.id === chatId)!;
const generalId = async (sid: string) => (await chats(sid)).find((c) => c.name === GENERAL_ROOM)!.id;

const connect = async (sid: string) => {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
};
function ok<T>(res: Ack<T>): T {
  if (!res.ok) throw new Error(`expected ok, got: ${res.error}`);
  return res.data;
}
const send = async (s: ClientSocket, chatId: number, text: string) =>
  ok<MessageDto>(await s.timeout(5000).emitWithAck('message:send', { chatId, text }));
const read = (s: ClientSocket, chatId: number, messageId: number): Promise<Ack<UnreadEvent>> =>
  s.timeout(5000).emitWithAck('chat:read', { chatId, messageId });

describe('unread counts', () => {
  it('counts messages from others, not own or deleted ones, and starts new members at zero', async () => {
    const alice = await signUp(app, 'alice');
    const gid = await generalId(alice);
    const a = await connect(alice);
    await send(a, gid, 'before bob joined');

    const bob = await signUp(app, 'bob');
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 0 });
    const b = await connect(bob);

    const m1 = await send(a, gid, 'one');
    await send(a, gid, 'two');
    const m3 = await send(a, gid, 'three');
    await send(b, gid, 'bob writes'); // writing marks the chat read for bob
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 0 });

    const m4 = await send(a, gid, 'four');
    await send(a, gid, 'five');
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 2 });
    ok(await a.timeout(5000).emitWithAck('message:delete', { messageId: m4.id }));
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 1 });
    // Alice wrote all of them, so none are unread for her.
    expect(await chatOf(alice, gid)).toMatchObject({ unread: 0 });
    expect(m1.id < m3.id).toBe(true);
  });

  it('caps the count at UNREAD_CAP', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const gid = await generalId(alice);
    const authorId = await userId('alice');
    await db.message.createMany({
      data: Array.from({ length: UNREAD_CAP + 50 }, (_, i) => ({ chatId: gid, authorId, text: `m${i}` })),
    });
    expect(await chatOf(bob, gid)).toMatchObject({ unread: UNREAD_CAP });
  });

  it('a new room member does not inherit the history as unread', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const created = await req(alice, 'POST', '/api/rooms', { name: 'lab' });
    const roomId = created.json<ChatSummary>().id;
    const a = await connect(alice);
    for (let i = 0; i < 3; i++) await send(a, roomId, `old ${i}`);
    const joined = await req(bob, 'POST', `/api/rooms/${roomId}/join`);
    expect(joined.json<ChatSummary>()).toMatchObject({ unread: 0 });
    await send(a, roomId, 'new');
    expect(await chatOf(bob, roomId)).toMatchObject({ unread: 1 });
  });

  it('counts DM messages for the other participant', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    await req(alice, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(bob, 'POST', '/api/friends/requests', { username: 'alice' });
    const dm = (await req(alice, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    const a = await connect(alice);
    await send(a, dm.id, 'hi');
    await send(a, dm.id, 'there');
    expect(await chatOf(bob, dm.id)).toMatchObject({ unread: 2 });
    expect(await chatOf(alice, dm.id)).toMatchObject({ unread: 0 });
  });
});

describe('chat:read', () => {
  it('clears the count and tells every tab of that user', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const gid = await generalId(alice);
    const a = await connect(alice);
    const b1 = await connect(bob);
    const b2 = await connect(bob);
    const m1 = await send(a, gid, 'one');
    const m2 = await send(a, gid, 'two');

    const other = new Promise<UnreadEvent>((resolve) => b2.once('chat:unread', resolve));
    const res = ok(await read(b1, gid, m1.id));
    expect(res).toEqual({ chatId: gid, unread: 1, lastReadMessageId: m1.id });
    expect(await other).toEqual(res);

    ok(await read(b1, gid, m2.id));
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 0, lastReadMessageId: m2.id });
  });

  it('never moves back and never past the newest message', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const gid = await generalId(alice);
    const a = await connect(alice);
    const b = await connect(bob);
    const m1 = await send(a, gid, 'one');
    const m2 = await send(a, gid, 'two');

    ok(await read(b, gid, m2.id));
    expect(ok(await read(b, gid, m1.id))).toMatchObject({ lastReadMessageId: m2.id, unread: 0 });

    // A made-up future id is clamped to the newest message, so later messages still count.
    expect(ok(await read(b, gid, m2.id + 1000))).toMatchObject({ lastReadMessageId: m2.id });
    await send(a, gid, 'three');
    expect(await chatOf(bob, gid)).toMatchObject({ unread: 1 });
  });

  it('is refused for chats the user is not a member of', async () => {
    const alice = await signUp(app, 'alice');
    const bob = await signUp(app, 'bob');
    const created = await req(alice, 'POST', '/api/rooms', { name: 'secret', visibility: 'private' });
    const roomId = created.json<ChatSummary>().id;
    const a = await connect(alice);
    const m = await send(a, roomId, 'psst');
    const b = await connect(bob);
    expect(await read(b, roomId, m.id)).toEqual({ ok: false, error: 'Chat not found' });
    expect(await read(b, roomId, 0)).toMatchObject({ ok: false });
  });
});
