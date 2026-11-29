import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type {
  ChatListResponse,
  ChatMembersResponse,
  ChatSummary,
  InvitationListResponse,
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
beforeEach(() => resetDb(db));
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await new Promise((r) => setTimeout(r, 50));
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
const req = (sid: string, method: Method, path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });

interface Actor {
  sid: string;
  id: number;
}

async function user(name: string): Promise<Actor> {
  const sid = await signUp(app, name);
  const { id } = await db.user.findUniqueOrThrow({ where: { username: name } });
  return { sid, id };
}

/** A room owned by `owner` with the given admins and members. */
async function room(owner: Actor, admins: Actor[] = [], members: Actor[] = [], visibility = 'public') {
  const res = await req(owner.sid, 'POST', '/api/rooms', {
    name: `r${Math.random()}`.slice(0, 12),
    visibility,
  });
  expect(res.statusCode, res.body).toBe(201);
  const chat = res.json<ChatSummary>();
  await db.chatMember.createMany({
    data: [
      ...admins.map((a) => ({ chatId: chat.id, userId: a.id, role: 'admin' as const })),
      ...members.map((m) => ({ chatId: chat.id, userId: m.id })),
    ],
  });
  return chat.id;
}

const ban = (actor: Actor, chatId: number, target: Actor) =>
  req(actor.sid, 'POST', `/api/rooms/${chatId}/bans`, { userId: target.id });
const roles = async (actor: Actor, chatId: number) =>
  Object.fromEntries(
    (await req(actor.sid, 'GET', `/api/chats/${chatId}/members`))
      .json<ChatMembersResponse>()
      .members.map((m) => [m.username, m.role]),
  );

async function open(actor: Actor): Promise<ClientSocket> {
  const s = await connectSocket(url, actor.sid);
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

describe('ban permission matrix', () => {
  it.each([
    // actor, target, expected status
    ['owner', 'admin', 204],
    ['owner', 'member', 204],
    ['admin', 'member', 204],
    ['admin', 'admin2', 403],
    ['admin', 'owner', 403],
    ['member', 'member2', 403],
    ['outsider', 'member', 404],
    ['owner', 'owner', 400],
  ] as const)('%s bans %s → %i', async (actorName, targetName, status) => {
    const people = {
      owner: await user('owner'),
      admin: await user('admin'),
      admin2: await user('admin2'),
      member: await user('member'),
      member2: await user('member2'),
      outsider: await user('outsider'),
    };
    const chatId = await room(people.owner, [people.admin, people.admin2], [people.member, people.member2]);
    const res = await ban(people[actorName], chatId, people[targetName]);
    expect(res.statusCode, res.body).toBe(status);
    const isMember = await db.chatMember.count({ where: { chatId, userId: people[targetName].id } });
    expect(isMember).toBe(status === 204 ? 0 : 1);
  });
});

describe('bans', () => {
  it('a banned user loses access, cannot rejoin, shows in the ban list; unban lets them rejoin', async () => {
    const owner = await user('owner');
    const admin = await user('admin');
    const bob = await user('bob');
    const chatId = await room(owner, [admin], [bob]);

    expect((await ban(admin, chatId, bob)).statusCode).toBe(204);
    expect((await req(bob.sid, 'GET', `/api/chats/${chatId}/messages`)).statusCode).toBe(404);
    expect((await req(bob.sid, 'POST', `/api/rooms/${chatId}/join`)).statusCode).toBe(403);
    // Banning again keeps the original "banned by".
    expect((await ban(owner, chatId, bob)).statusCode).toBe(204);

    const list = await req(admin.sid, 'GET', `/api/rooms/${chatId}/bans`);
    expect(list.json<RoomBansResponse>().bans).toEqual([
      {
        user: { id: bob.id, username: 'bob' },
        bannedBy: { id: admin.id, username: 'admin' },
        createdAt: expect.any(String),
      },
    ]);
    expect((await req(bob.sid, 'GET', `/api/rooms/${chatId}/bans`)).statusCode).toBe(404);

    expect((await req(admin.sid, 'DELETE', `/api/rooms/${chatId}/bans/${bob.id}`)).statusCode).toBe(204);
    expect((await req(admin.sid, 'DELETE', `/api/rooms/${chatId}/bans/${bob.id}`)).statusCode).toBe(404);
    expect((await req(bob.sid, 'POST', `/api/rooms/${chatId}/join`)).statusCode).toBe(200);
  });

  it('regular members cannot see the ban list or unban', async () => {
    const owner = await user('owner');
    const bob = await user('bob');
    const carol = await user('carol');
    const chatId = await room(owner, [], [bob, carol]);
    await ban(owner, chatId, carol);
    expect((await req(bob.sid, 'GET', `/api/rooms/${chatId}/bans`)).statusCode).toBe(403);
    expect((await req(bob.sid, 'DELETE', `/api/rooms/${chatId}/bans/${carol.id}`)).statusCode).toBe(403);
  });

  it('a non-member can be banned pre-emptively; their pending invitation is dropped', async () => {
    const owner = await user('owner');
    const bob = await user('bob');
    const chatId = await room(owner, [], [], 'private');
    await req(owner.sid, 'POST', `/api/rooms/${chatId}/invitations`, { username: 'bob' });
    const bobTab = await open(bob);
    const notified = next(bobTab, 'invitations:changed');
    expect((await ban(owner, chatId, bob)).statusCode).toBe(204);
    await notified;
    const inv = await req(bob.sid, 'GET', '/api/invitations');
    expect(inv.json<InvitationListResponse>().invitations).toEqual([]);
    expect((await req(owner.sid, 'POST', `/api/rooms/${chatId}/bans`, { userId: 999999 })).statusCode).toBe(
      404,
    );
  });

  it('access is cut live: the banned tab is unsubscribed and told to refresh; others hear it', async () => {
    const owner = await user('owner');
    const bob = await user('bob');
    const chatId = await room(owner, [], [bob]);
    const ownerTab = await open(owner);
    const bobTab = await open(bob);

    const bobRefresh = next(bobTab, 'chats:changed');
    const ownerHears = next<{ chatId: number }>(ownerTab, 'members:changed');
    await ban(owner, chatId, bob);
    await bobRefresh;
    expect(await ownerHears).toEqual({ chatId });

    const leaked: MessageDto[] = [];
    bobTab.on('message:new', (m) => leaked.push(m));
    await ownerTab.timeout(2_000).emitWithAck('message:send', { chatId, text: 'secret' });
    await new Promise((r) => setTimeout(r, 150));
    expect(leaked).toEqual([]);
    const ack = await bobTab.timeout(2_000).emitWithAck('message:send', { chatId, text: 'let me in' });
    expect(ack.ok).toBe(false);
  });

  it('a pre-emptive ban and an unban also tell the room, so admins’ ban lists follow', async () => {
    const owner = await user('owner');
    const admin = await user('admin');
    const eve = await user('eve');
    const chatId = await room(owner, [admin]);
    const adminTab = await open(admin);

    const onBan = next<{ chatId: number }>(adminTab, 'members:changed');
    expect((await ban(owner, chatId, eve)).statusCode).toBe(204); // eve was never a member
    expect(await onBan).toEqual({ chatId });

    const onUnban = next<{ chatId: number }>(adminTab, 'members:changed');
    expect((await req(owner.sid, 'DELETE', `/api/rooms/${chatId}/bans/${eve.id}`)).statusCode).toBe(204);
    expect(await onUnban).toEqual({ chatId });
  });
});

describe('admins', () => {
  it('admins grant and remove admin rights; the owner keeps theirs; members cannot', async () => {
    const owner = await user('owner');
    const admin = await user('admin');
    const bob = await user('bob');
    const carol = await user('carol');
    const chatId = await room(owner, [admin], [bob, carol]);
    const bobTab = await open(bob);

    const promoted = next(bobTab, 'chats:changed');
    expect((await req(admin.sid, 'PUT', `/api/rooms/${chatId}/admins/${bob.id}`)).statusCode).toBe(204);
    await promoted;
    const bobChats = (await req(bob.sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
    expect(bobChats.find((c) => c.id === chatId)?.role).toBe('admin');
    expect(await roles(owner, chatId)).toEqual({
      owner: 'owner',
      admin: 'admin',
      bob: 'admin',
      carol: 'member',
    });

    // Any admin can remove another admin (not the owner); idempotent for plain members.
    expect((await req(bob.sid, 'DELETE', `/api/rooms/${chatId}/admins/${admin.id}`)).statusCode).toBe(204);
    expect((await req(bob.sid, 'DELETE', `/api/rooms/${chatId}/admins/${owner.id}`)).statusCode).toBe(403);
    expect((await req(owner.sid, 'DELETE', `/api/rooms/${chatId}/admins/${owner.id}`)).statusCode).toBe(403);
    expect((await req(bob.sid, 'DELETE', `/api/rooms/${chatId}/admins/${carol.id}`)).statusCode).toBe(204);
    expect(await roles(owner, chatId)).toMatchObject({ owner: 'owner', admin: 'member', bob: 'admin' });

    // Demoted admin is a member now: can't manage admins or ban.
    expect((await req(admin.sid, 'PUT', `/api/rooms/${chatId}/admins/${carol.id}`)).statusCode).toBe(403);
    expect((await ban(admin, chatId, carol)).statusCode).toBe(403);
    // Unknown targets.
    expect((await req(owner.sid, 'PUT', `/api/rooms/${chatId}/admins/999999`)).statusCode).toBe(404);
  });
});

describe('delete room', () => {
  it('only the owner deletes; messages, members, bans and invitations go; members are told live', async () => {
    const owner = await user('owner');
    const admin = await user('admin');
    const bob = await user('bob');
    const carol = await user('carol');
    const chatId = await room(owner, [admin], [bob], 'private');
    await req(owner.sid, 'POST', `/api/rooms/${chatId}/invitations`, { username: 'carol' });
    await db.message.create({ data: { chatId, authorId: bob.id, text: 'hello' } });

    expect((await req(admin.sid, 'DELETE', `/api/rooms/${chatId}`)).statusCode).toBe(403);
    expect((await req(carol.sid, 'DELETE', `/api/rooms/${chatId}`)).statusCode).toBe(404);

    const bobTab = await open(bob);
    const carolTab = await open(carol);
    const bobRefresh = next(bobTab, 'chats:changed');
    const carolInvites = next(carolTab, 'invitations:changed');
    expect((await req(owner.sid, 'DELETE', `/api/rooms/${chatId}`)).statusCode).toBe(204);
    await bobRefresh;
    await carolInvites;

    expect(await db.chat.count({ where: { id: chatId } })).toBe(0);
    expect(await db.message.count({ where: { chatId } })).toBe(0);
    expect(await db.chatMember.count({ where: { chatId } })).toBe(0);
    expect(await db.roomInvitation.count({ where: { chatId } })).toBe(0);
    const bobChats = (await req(bob.sid, 'GET', '/api/chats')).json<ChatListResponse>().chats;
    expect(bobChats.map((c) => c.name)).toEqual(['general']);
    expect((await req(owner.sid, 'DELETE', `/api/rooms/${chatId}`)).statusCode).toBe(404);
  });

  it('nobody can delete or moderate the ownerless `general` room', async () => {
    const alice = await user('alice');
    const bob = await user('bob');
    const general = (await req(alice.sid, 'GET', '/api/chats')).json<ChatListResponse>().chats[0]!.id;
    expect((await req(alice.sid, 'DELETE', `/api/rooms/${general}`)).statusCode).toBe(403);
    expect((await ban(alice, general, bob)).statusCode).toBe(403);
  });
});
