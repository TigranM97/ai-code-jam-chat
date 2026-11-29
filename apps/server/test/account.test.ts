import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  ChatListResponse,
  ChatSummary,
  HistoryResponse,
  MessageDto,
  RoomBansResponse,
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
beforeEach(async () => {
  await resetDb(db);
  await rm(app.files.dir, { recursive: true, force: true });
  await mkdir(app.files.dir, { recursive: true });
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await new Promise((r) => setTimeout(r, 50));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const PASSWORD = 'Password-123';
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const req = (sid: string | null, method: Method, path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: sid ? { [SESSION_COOKIE]: sid } : {}, payload });
const deleteAccount = (sid: string | null, password = PASSWORD) =>
  req(sid, 'DELETE', '/api/account', { password });
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;
const storedFiles = async () => (await readdir(app.files.dir)).sort();

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

function next(socket: ClientSocket, event: 'chats:changed' | 'friends:changed' | 'invitations:changed') {
  return new Promise<void>((resolve) => socket.once(event, () => resolve()));
}

function membersChangedFor(socket: ClientSocket, chatId: number) {
  return new Promise<void>((resolve) => {
    const on = (p: { chatId: number }) => {
      if (p.chatId !== chatId) return;
      socket.off('members:changed', on);
      resolve();
    };
    socket.on('members:changed', on);
  });
}

async function room(ownerSid: string, visibility: 'public' | 'private' = 'public'): Promise<number> {
  const res = await req(ownerSid, 'POST', '/api/rooms', {
    name: `r-${randomUUID().slice(0, 8)}`,
    visibility,
  });
  expect(res.statusCode).toBe(201);
  return res.json<ChatSummary>().id;
}

async function join(sid: string, chatId: number) {
  expect((await req(sid, 'POST', `/api/rooms/${chatId}/join`)).statusCode).toBe(200);
}

async function send(socket: ClientSocket, chatId: number, text: string): Promise<MessageDto> {
  const ack = await socket.emitWithAck('message:send', { chatId, text });
  if (!ack.ok) throw new Error(`send failed: ${ack.error}`);
  return ack.data;
}

function multipart(name: string, body: string) {
  const boundary = `----chat${randomUUID()}`;
  return {
    payload: Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n` +
        `Content-Type: text/plain\r\n\r\n${body}\r\n--${boundary}--\r\n`,
    ),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function uploadFile(sid: string, chatId: number, name: string): Promise<MessageDto> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/chats/${chatId}/attachments`,
    cookies: { [SESSION_COOKIE]: sid },
    ...multipart(name, `contents of ${name}`),
  });
  expect(res.statusCode).toBe(201);
  return res.json<MessageDto>();
}

async function befriend(sidA: string, nameA: string, sidB: string, nameB: string) {
  await req(sidA, 'POST', '/api/friends/requests', { username: nameB });
  await req(sidB, 'POST', '/api/friends/requests', { username: nameA });
}

describe('DELETE /api/account', () => {
  it('needs a session and the right password; a refusal changes nothing', async () => {
    expect((await deleteAccount(null)).statusCode).toBe(401);
    const sid = await signUp(app, 'alice');
    const owned = await room(sid);

    const wrong = await deleteAccount(sid, 'Wrong-pass-1');
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ fields: { password: 'Password is incorrect' } });
    expect((await req(sid, 'DELETE', '/api/account', {})).statusCode).toBe(400);
    expect(await db.user.count({ where: { username: 'alice' } })).toBe(1);
    expect(await db.chat.count({ where: { id: owned } })).toBe(1);
    expect((await req(sid, 'GET', '/api/auth/me')).statusCode).toBe(200);
  });

  it('removes the account and signs out every session live; the email and username are free again', async () => {
    const sid = await signUp(app, 'alice');
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: PASSWORD },
    });
    const other = login.cookies.find((c) => c.name === SESSION_COOKIE)!.value;
    const otherTab = await open(other);
    const ended = new Promise<void>((resolve) => otherTab.once('session:ended', () => resolve()));

    const res = await deleteAccount(sid);
    expect(res.statusCode).toBe(204);
    expect(res.cookies.find((c) => c.name === SESSION_COOKIE)?.value).toBe('');
    await ended;

    expect(await db.user.count()).toBe(0);
    expect(await db.session.count()).toBe(0);
    expect((await req(sid, 'GET', '/api/auth/me')).statusCode).toBe(401);
    expect((await req(other, 'GET', '/api/auth/me')).statusCode).toBe(401);
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alice@example.com', password: PASSWORD },
    });
    expect(relogin.statusCode).toBe(401);
    await signUp(app, 'alice'); // same email + username
  });

  it('deletes owned rooms with their messages and files; other rooms keep their messages as "Deleted user"', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const alice = await open(sidA);
    const bob = await open(sidB);

    // Alice's own rooms, one public and one private, each with files from both users.
    const ownedPublic = await room(sidA);
    const ownedPrivate = await room(sidA, 'private');
    await join(sidB, ownedPublic);
    await uploadFile(sidA, ownedPublic, 'alice-own.txt');
    const bobsFileThere = await uploadFile(sidB, ownedPublic, 'bob-in-alice-room.txt');
    await uploadFile(sidA, ownedPrivate, 'alice-private.txt');
    await send(bob, ownedPublic, 'hello in alice room');

    // Bob's room, where Alice is a member and has posted a message and a file.
    const bobsRoom = await room(sidB);
    await join(sidA, bobsRoom);
    const aliceText = await send(alice, bobsRoom, 'alice was here');
    const aliceFile = await uploadFile(sidA, bobsRoom, 'alice-in-bob-room.txt');
    const bobReply = await bob.emitWithAck('message:send', {
      chatId: bobsRoom,
      text: 'reply to alice',
      replyToId: Number(aliceText.id),
    });
    expect(bobReply.ok).toBe(true);
    expect(await storedFiles()).toHaveLength(4);

    const roomGone = next(bob, 'chats:changed');
    const membersLeft = membersChangedFor(bob, bobsRoom);
    expect((await deleteAccount(sidA)).statusCode).toBe(204);
    await Promise.all([roomGone, membersLeft]);
    // Even the uploader of a file in a deleted room can't get it any more.
    expect((await req(sidB, 'GET', `/api/attachments/${bobsFileThere.attachment!.id}`)).statusCode).toBe(404);

    // Owned rooms: gone with messages, attachments and files.
    expect(await db.chat.count({ where: { id: { in: [ownedPublic, ownedPrivate] } } })).toBe(0);
    expect(await db.message.count({ where: { chatId: { in: [ownedPublic, ownedPrivate] } } })).toBe(0);
    const { chats } = (await req(sidB, 'GET', '/api/chats')).json<ChatListResponse>();
    expect(chats.map((c) => c.id)).not.toContain(ownedPublic);
    expect(await storedFiles()).toEqual([
      (await db.attachment.findFirstOrThrow({ where: { name: 'alice-in-bob-room.txt' } })).storageKey,
    ]);

    // Bob's room: Alice is no longer a member; her message and file stay, by "Deleted user".
    const members = await db.chatMember.findMany({ where: { chatId: bobsRoom } });
    expect(members.map((m) => m.userId)).toEqual([await userId('bob')]);
    const history = (await req(sidB, 'GET', `/api/chats/${bobsRoom}/messages`)).json<HistoryResponse>();
    expect(history.messages.map((m) => [m.text, m.author?.username ?? null])).toEqual([
      ['alice was here', null],
      ['', null],
      ['reply to alice', 'bob'],
    ]);
    expect(history.messages[2]?.replyTo).toMatchObject({ author: null, text: 'alice was here' });
    const download = await req(sidB, 'GET', `/api/attachments/${aliceFile.attachment!.id}`);
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('contents of alice-in-bob-room.txt');
  });

  it('keeps the DM readable but frozen for the other participant and ends the friendship', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await befriend(sidA, 'alice', sidB, 'bob');
    const dm = (await req(sidA, 'POST', `/api/dms/${await userId('bob')}`)).json<ChatSummary>();
    const alice = await open(sidA);
    const bob = await open(sidB);
    await send(alice, dm.id, 'hi bob');

    const friends = next(bob, 'friends:changed');
    const chatsChanged = next(bob, 'chats:changed');
    expect((await deleteAccount(sidA)).statusCode).toBe(204);
    await Promise.all([friends, chatsChanged]);

    expect(await db.friendship.count()).toBe(0);
    const summary = (await req(sidB, 'GET', '/api/chats'))
      .json<ChatListResponse>()
      .chats.find((c) => c.id === dm.id);
    expect(summary?.dm).toEqual({ peer: null, frozen: 'deleted' });
    const history = (await req(sidB, 'GET', `/api/chats/${dm.id}/messages`)).json<HistoryResponse>();
    expect(history.messages.map((m) => [m.text, m.author])).toEqual([['hi bob', null]]);
    const refused = await bob.emitWithAck('message:send', { chatId: dm.id, text: 'still there?' });
    expect(refused.ok).toBe(false);
  });

  it('clears friend requests, user bans, room bans and invitations, and tells the people involved', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    const sidD = await signUp(app, 'dave');
    const daveId = await userId('dave');

    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' }); // pending, to bob
    await req(sidC, 'PUT', `/api/user-bans/${await userId('alice')}`); // carol banned alice

    // Bob's room: alice is an admin there and banned dave; alice herself is banned from carol's room.
    const bobsRoom = await room(sidB);
    await join(sidA, bobsRoom);
    await req(sidB, 'PUT', `/api/rooms/${bobsRoom}/admins/${await userId('alice')}`);
    expect((await req(sidA, 'POST', `/api/rooms/${bobsRoom}/bans`, { userId: daveId })).statusCode).toBe(204);
    const carolsRoom = await room(sidC);
    await req(sidC, 'POST', `/api/rooms/${carolsRoom}/bans`, { userId: await userId('alice') });

    // Invitations: alice invited dave to bob's private room, and bob to her own private room.
    const bobsPrivate = await room(sidB, 'private');
    await db.chatMember.create({ data: { chatId: bobsPrivate, userId: await userId('alice') } });
    expect(
      (await req(sidA, 'POST', `/api/rooms/${bobsPrivate}/invitations`, { username: 'dave' })).statusCode,
    ).toBe(204);
    const alicePrivate = await room(sidA, 'private');
    expect(
      (await req(sidA, 'POST', `/api/rooms/${alicePrivate}/invitations`, { username: 'bob' })).statusCode,
    ).toBe(204);

    const bob = await open(sidB);
    const carol = await open(sidC);
    const dave = await open(sidD);
    const told = [
      next(bob, 'friends:changed'),
      next(carol, 'friends:changed'),
      membersChangedFor(bob, bobsRoom),
      membersChangedFor(carol, carolsRoom),
      next(bob, 'invitations:changed'),
      next(dave, 'invitations:changed'),
    ];
    expect((await deleteAccount(sidA)).statusCode).toBe(204);
    await Promise.all(told);

    expect(await db.friendRequest.count()).toBe(0);
    expect(await db.userBan.count()).toBe(0);
    // Dave's ban in bob's room stays, now "banned by" a deleted user; alice's own ban is gone.
    const bans = (await req(sidB, 'GET', `/api/rooms/${bobsRoom}/bans`)).json<RoomBansResponse>().bans;
    expect(bans.map((b) => [b.user.id, b.bannedBy])).toEqual([[daveId, null]]);
    expect(await db.roomBan.count({ where: { chatId: carolsRoom } })).toBe(0);
    // The invitation alice sent stays valid; the one to her deleted room is gone.
    const daveInv = await db.roomInvitation.findMany({ where: { inviteeId: daveId } });
    expect(daveInv).toMatchObject([{ chatId: bobsPrivate, inviterId: null }]);
    expect(await db.roomInvitation.count({ where: { inviteeId: await userId('bob') } })).toBe(0);
  });

  it('also deletes a room created by a request that was already running', async () => {
    const sidA = await signUp(app, 'alice');
    const alice = await userId('alice');
    // Simulate the race: a room appears after the owned rooms were listed. The first user delete
    // hits the RESTRICT owner FK, and the retry deletes the late room too.
    let injected = false;
    const original = app.db.chat.findMany.bind(app.db.chat);
    const spy = (async (args: Parameters<typeof original>[0]) => {
      const result = await original(args);
      if (!injected && args?.where && 'ownerId' in args.where) {
        injected = true;
        await db.chat.create({
          data: {
            type: 'room',
            name: 'late-room',
            nameKey: 'late-room',
            visibility: 'public',
            ownerId: alice,
            members: { create: { userId: alice, role: 'owner' } },
          },
        });
      }
      return result;
    }) as typeof original;
    app.db.chat.findMany = spy;
    try {
      expect((await deleteAccount(sidA)).statusCode).toBe(204);
    } finally {
      app.db.chat.findMany = original;
    }
    expect(injected).toBe(true);
    expect(await db.chat.count({ where: { name: 'late-room' } })).toBe(0);
    expect(await db.user.count()).toBe(0);
  });
});
