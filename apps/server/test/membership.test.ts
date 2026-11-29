import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChatListResponse, ChatSummary, InvitationListResponse, MessageDto } from '@chat/shared';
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

const req = (sid: string, method: 'GET' | 'POST', path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });

async function createRoom(sid: string, name: string, visibility = 'public'): Promise<ChatSummary> {
  const res = await req(sid, 'POST', '/api/rooms', { name, visibility });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<ChatSummary>();
}

const chatNames = async (sid: string) =>
  (await req(sid, 'GET', '/api/chats')).json<ChatListResponse>().chats.map((c) => c.name);

const invitations = async (sid: string) =>
  (await req(sid, 'GET', '/api/invitations')).json<InvitationListResponse>().invitations;

const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

function next<T = void>(s: ClientSocket, event: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 2_000);
    (s as unknown as { once: (e: string, cb: (a: T) => void) => void }).once(event, (arg) => {
      clearTimeout(timer);
      resolve(arg);
    });
  });
}

describe('join and leave', () => {
  it('joins a public room (idempotently) and leaves it', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Lobby');

    const joined = await req(sidB, 'POST', `/api/rooms/${room.id}/join`);
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toMatchObject({ id: room.id, name: 'Lobby', role: 'member' });
    expect((await req(sidB, 'POST', `/api/rooms/${room.id}/join`)).statusCode).toBe(200);
    expect(await chatNames(sidB)).toEqual(['general', 'Lobby']);
    expect(await db.chatMember.count({ where: { chatId: room.id } })).toBe(2);

    expect((await req(sidB, 'POST', `/api/rooms/${room.id}/leave`)).statusCode).toBe(204);
    expect(await chatNames(sidB)).toEqual(['general']);
    expect((await req(sidB, 'GET', `/api/chats/${room.id}/messages`)).statusCode).toBe(404);
    // Not a member any more.
    expect((await req(sidB, 'POST', `/api/rooms/${room.id}/leave`)).statusCode).toBe(404);
  });

  it('the owner cannot leave', async () => {
    const sid = await signUp(app, 'alice');
    const room = await createRoom(sid, 'Lobby');
    const res = await req(sid, 'POST', `/api/rooms/${room.id}/leave`);
    expect(res.statusCode).toBe(403);
    expect(await chatNames(sid)).toContain('Lobby');
  });

  it('private rooms and banned users cannot join', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const secret = await createRoom(sidA, 'Secret', 'private');
    expect((await req(sidB, 'POST', `/api/rooms/${secret.id}/join`)).statusCode).toBe(404);
    expect((await req(sidB, 'POST', `/api/rooms/999999/join`)).statusCode).toBe(404);

    const lobby = await createRoom(sidA, 'Lobby');
    await db.roomBan.create({
      data: { chatId: lobby.id, userId: await userId('bob'), bannedById: await userId('alice') },
    });
    const res = await req(sidB, 'POST', `/api/rooms/${lobby.id}/join`);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'You are banned from this room' });
  });

  it('joining subscribes open tabs live; members hear joins and leaves; leaving unsubscribes', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Lobby');
    const alice = await open(sidA);
    const bob = await open(sidB);

    const bobChanged = next(bob, 'chats:changed');
    const aliceHears = next<{ chatId: number }>(alice, 'members:changed');
    await req(sidB, 'POST', `/api/rooms/${room.id}/join`);
    await bobChanged;
    expect(await aliceHears).toEqual({ chatId: room.id });

    const got = next<MessageDto>(bob, 'message:new');
    await alice.timeout(2_000).emitWithAck('message:send', { chatId: room.id, text: 'welcome' });
    expect(await got).toMatchObject({ chatId: room.id, text: 'welcome' });

    const aliceHearsLeave = next<{ chatId: number }>(alice, 'members:changed');
    await req(sidB, 'POST', `/api/rooms/${room.id}/leave`);
    await aliceHearsLeave;
    const missed: MessageDto[] = [];
    bob.on('message:new', (m) => missed.push(m));
    await alice.timeout(2_000).emitWithAck('message:send', { chatId: room.id, text: 'gone?' });
    await new Promise((r) => setTimeout(r, 150));
    expect(missed).toEqual([]);
    const ack = await bob.timeout(2_000).emitWithAck('message:send', { chatId: room.id, text: 'x' });
    expect(ack).toEqual({ ok: false, error: 'Chat not found' });
  });
});

describe('invitations', () => {
  it('a member invites by username; the invitee sees it and accepts', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Secret', 'private');
    const bobTab = await open(sidB);

    const notified = next(bobTab, 'invitations:changed');
    const res = await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'BOB' });
    expect(res.statusCode, res.body).toBe(204);
    await notified;

    const [inv, ...rest] = await invitations(sidB);
    expect(rest).toEqual([]);
    expect(inv).toMatchObject({
      room: { id: room.id, name: 'Secret', description: '' },
      inviter: { username: 'alice' },
    });
    // Inviting again is a no-op.
    await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    expect(await invitations(sidB)).toHaveLength(1);

    const joinedLive = next(bobTab, 'chats:changed');
    const accepted = await req(sidB, 'POST', `/api/invitations/${inv!.id}/accept`);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ id: room.id, role: 'member', visibility: 'private' });
    await joinedLive;
    expect(await invitations(sidB)).toEqual([]);
    expect(await chatNames(sidB)).toEqual(['general', 'Secret']);

    // Now a member, bob can invite others too.
    await signUp(app, 'carol');
    expect(
      (await req(sidB, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'carol' })).statusCode,
    ).toBe(204);
  });

  it('declining removes the invitation without joining', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Secret', 'private');
    await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    const [inv] = await invitations(sidB);
    expect((await req(sidB, 'POST', `/api/invitations/${inv!.id}/decline`)).statusCode).toBe(204);
    expect(await invitations(sidB)).toEqual([]);
    expect(await chatNames(sidB)).toEqual(['general']);
    expect((await req(sidB, 'POST', `/api/invitations/${inv!.id}/accept`)).statusCode).toBe(404);
  });

  it('only the invitee can act on an invitation', async () => {
    const sidA = await signUp(app, 'alice');
    await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    const room = await createRoom(sidA, 'Secret', 'private');
    await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    const inv = await db.roomInvitation.findFirstOrThrow();
    expect((await req(sidC, 'POST', `/api/invitations/${inv.id}/accept`)).statusCode).toBe(404);
    expect((await req(sidC, 'POST', `/api/invitations/${inv.id}/decline`)).statusCode).toBe(404);
    expect(await invitations(sidC)).toEqual([]);
    expect(await db.roomInvitation.count()).toBe(1);
  });

  it('validates invitations', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await signUp(app, 'carol');
    const secret = await createRoom(sidA, 'Secret', 'private');
    const lobby = await createRoom(sidA, 'Lobby');
    const invite = (sid: string, chatId: number, username: string) =>
      req(sid, 'POST', `/api/rooms/${chatId}/invitations`, { username });

    expect((await invite(sidA, lobby.id, 'bob')).statusCode).toBe(400); // public room
    expect((await invite(sidB, secret.id, 'carol')).statusCode).toBe(404); // not a member
    const unknown = await invite(sidA, secret.id, 'nobody');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ fields: { username: 'No user with that username' } });
    expect((await invite(sidA, secret.id, 'alice')).statusCode).toBe(409); // already a member
    expect((await invite(sidA, secret.id, '')).statusCode).toBe(400);

    await db.roomBan.create({
      data: { chatId: secret.id, userId: await userId('carol'), bannedById: await userId('alice') },
    });
    expect((await invite(sidA, secret.id, 'carol')).statusCode).toBe(409);
  });

  it('an invitation is void once the invitee is banned', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Secret', 'private');
    await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    const [inv] = await invitations(sidB);
    await db.roomBan.create({
      data: { chatId: room.id, userId: await userId('bob'), bannedById: await userId('alice') },
    });
    expect((await req(sidB, 'POST', `/api/invitations/${inv!.id}/accept`)).statusCode).toBe(403);
    expect(await invitations(sidB)).toEqual([]);
    expect(await chatNames(sidB)).toEqual(['general']);
  });

  it('joining a public room clears a pending invitation to it', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = await createRoom(sidA, 'Secret', 'private');
    await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    await app.inject({
      method: 'PATCH',
      url: `/api/rooms/${room.id}`,
      cookies: { [SESSION_COOKIE]: sidA },
      payload: { visibility: 'public' },
    });
    expect((await req(sidB, 'POST', `/api/rooms/${room.id}/join`)).statusCode).toBe(200);
    expect(await invitations(sidB)).toEqual([]);
  });
});
