import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChatSummary, MessageDto } from '@chat/shared';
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

// One place that checks every access rule against every kind of user (§2.3–2.5). The other test
// files cover each feature's behaviour; this one is the matrix: who may do what, and that a refused
// action changes nothing. Users and sockets are created once; every case gets a fresh room.

const db = createTestDb();
let app: FastifyInstance;
let url: string;

const NAMES = [
  'owner',
  'admin',
  'admin2',
  'member',
  'target',
  'banned',
  'exiled',
  'outsider',
  'invitee',
] as const;
type Name = (typeof NAMES)[number];
interface Actor {
  sid: string;
  id: number;
  socket: ClientSocket;
}
const people = {} as Record<Name, Actor>;

beforeAll(async () => {
  app = await createTestApp(db);
  url = await listen(app);
  await resetDb(db);
  for (const name of NAMES) {
    const sid = await signUp(app, name);
    const { id } = await db.user.findUniqueOrThrow({ where: { username: name } });
    people[name] = { sid, id, socket: await connectSocket(url, sid) };
  }
});
afterAll(async () => {
  for (const p of Object.values(people)) p.socket.disconnect();
  await app.close();
  await db.$disconnect();
});

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
const req = (sid: string | null, method: Method, path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: sid ? { [SESSION_COOKIE]: sid } : {}, payload });
const status = async (...args: Parameters<typeof req>) => (await req(...args)).statusCode;

const okSend = async (a: Actor, chatId: number, text = 'hi') =>
  (await a.socket.timeout(2_000).emitWithAck('message:send', { chatId, text })).ok;
const okEdit = async (a: Actor, messageId: number, text = 'changed') =>
  (await a.socket.timeout(2_000).emitWithAck('message:edit', { messageId, text })).ok;
const okDelete = async (a: Actor, messageId: number) =>
  (await a.socket.timeout(2_000).emitWithAck('message:delete', { messageId })).ok;
const okRead = async (a: Actor, chatId: number, messageId: number) =>
  (await a.socket.timeout(2_000).emitWithAck('chat:read', { chatId, messageId })).ok;

let roomSeq = 0;

interface Room {
  chatId: number;
  /** A message by `target`, a plain member. */
  messageId: number;
}

/**
 * owner; admins `admin`, `admin2`; members `member`, `target`; banned `banned`, `exiled`
 * (a ban removes membership, so they're former members); `outsider`, `invitee` have no relation.
 */
async function makeRoom(visibility: 'public' | 'private'): Promise<Room> {
  const res = await req(people.owner.sid, 'POST', '/api/rooms', { name: `perm-${++roomSeq}`, visibility });
  expect(res.statusCode, res.body).toBe(201);
  const chatId = res.json<ChatSummary>().id;
  await db.chatMember.createMany({
    data: [
      { chatId, userId: people.admin.id, role: 'admin' },
      { chatId, userId: people.admin2.id, role: 'admin' },
      { chatId, userId: people.member.id },
      { chatId, userId: people.target.id },
    ],
  });
  await db.roomBan.createMany({
    data: ['banned', 'exiled'].map((n) => ({
      chatId,
      userId: people[n as Name].id,
      bannedById: people.owner.id,
    })),
  });
  const msg = await db.message.create({ data: { chatId, authorId: people.target.id, text: 'original' } });
  return { chatId, messageId: Number(msg.id) };
}

/** Everything a room action could change. */
async function snapshot(chatId: number) {
  const [chat, members, bans, invitations, messages] = await Promise.all([
    db.chat.findUnique({
      where: { id: chatId },
      select: { name: true, description: true, visibility: true },
    }),
    db.chatMember.findMany({
      where: { chatId },
      select: { userId: true, role: true, lastReadMessageId: true },
      orderBy: { userId: 'asc' },
    }),
    db.roomBan.findMany({ where: { chatId }, select: { userId: true }, orderBy: { userId: 'asc' } }),
    db.roomInvitation.findMany({ where: { chatId }, select: { inviteeId: true } }),
    db.message.findMany({
      where: { chatId },
      select: { id: true, text: true, editedAt: true, deletedAt: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  return { chat, members, bans, invitations, messages };
}

const ROLES = ['owner', 'admin', 'member', 'banned', 'outsider'] as const;
type Role = (typeof ROLES)[number];
/** HTTP status, or whether a socket action was acknowledged with `ok: true`. */
type Outcome = number | boolean;
type Row = Record<Role, Outcome>;

const row = (owner: Outcome, admin: Outcome, member: Outcome, banned: Outcome, outsider: Outcome): Row => ({
  owner,
  admin,
  member,
  banned,
  outsider,
});

interface Action {
  name: string;
  run: (actor: Actor, room: Room) => Promise<Outcome>;
  public: Row;
  /** Defaults to `public`. */
  private?: Row;
}

const p = people;
// Columns:                                                           owner admin member banned outsider
const ACTIONS: Action[] = [
  {
    name: 'read history',
    run: (a, r) => status(a.sid, 'GET', `/api/chats/${r.chatId}/messages`),
    public: row(200, 200, 200, 404, 404),
  },
  {
    name: 'list members',
    run: (a, r) => status(a.sid, 'GET', `/api/chats/${r.chatId}/members`),
    public: row(200, 200, 200, 404, 404),
  },
  {
    name: 'send a message',
    run: (a, r) => okSend(a, r.chatId),
    public: row(true, true, true, false, false),
  },
  {
    name: 'mark as read',
    run: (a, r) => okRead(a, r.chatId, r.messageId),
    public: row(true, true, true, false, false),
  },
  {
    name: "edit another member's message",
    run: (a, r) => okEdit(a, r.messageId),
    public: row(false, false, false, false, false),
  },
  {
    name: "delete another member's message",
    run: (a, r) => okDelete(a, r.messageId),
    public: row(true, true, false, false, false),
  },
  {
    name: 'join',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/join`),
    public: row(200, 200, 200, 403, 200),
    private: row(200, 200, 200, 404, 404),
  },
  {
    name: 'leave',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/leave`),
    public: row(403, 204, 204, 404, 404),
  },
  {
    name: 'change settings',
    run: (a, r) => status(a.sid, 'PATCH', `/api/rooms/${r.chatId}`, { description: 'new' }),
    public: row(200, 403, 403, 404, 404),
  },
  {
    name: 'invite a user',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/invitations`, { username: 'invitee' }),
    public: row(400, 400, 400, 404, 404),
    private: row(204, 204, 204, 404, 404),
  },
  {
    name: 'view the ban list',
    run: (a, r) => status(a.sid, 'GET', `/api/rooms/${r.chatId}/bans`),
    public: row(200, 200, 403, 404, 404),
  },
  {
    name: 'ban a member',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/bans`, { userId: p.target.id }),
    public: row(204, 204, 403, 404, 404),
  },
  {
    name: 'ban an admin',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/bans`, { userId: p.admin2.id }),
    public: row(204, 403, 403, 404, 404),
  },
  {
    name: 'ban the owner',
    run: (a, r) => status(a.sid, 'POST', `/api/rooms/${r.chatId}/bans`, { userId: p.owner.id }),
    // The owner banning themselves is a 400 (nobody bans themselves).
    public: row(400, 403, 403, 404, 404),
  },
  {
    name: 'unban a user',
    run: (a, r) => status(a.sid, 'DELETE', `/api/rooms/${r.chatId}/bans/${p.exiled.id}`),
    public: row(204, 204, 403, 404, 404),
  },
  {
    name: 'make a member admin',
    run: (a, r) => status(a.sid, 'PUT', `/api/rooms/${r.chatId}/admins/${p.target.id}`),
    public: row(204, 204, 403, 404, 404),
  },
  {
    name: 'remove an admin',
    run: (a, r) => status(a.sid, 'DELETE', `/api/rooms/${r.chatId}/admins/${p.admin2.id}`),
    public: row(204, 204, 403, 404, 404),
  },
  {
    name: "remove the owner's admin rights",
    run: (a, r) => status(a.sid, 'DELETE', `/api/rooms/${r.chatId}/admins/${p.owner.id}`),
    public: row(403, 403, 403, 404, 404),
  },
  {
    name: 'delete the room',
    run: (a, r) => status(a.sid, 'DELETE', `/api/rooms/${r.chatId}`),
    public: row(204, 403, 403, 404, 404),
  },
];

const allowed = (o: Outcome) => o === true || (typeof o === 'number' && o < 300);

describe.each(['public', 'private'] as const)('room permission matrix: %s room', (visibility) => {
  const cases = ACTIONS.flatMap((action) =>
    ROLES.map((role) => [action.name, role, (action[visibility] ?? action.public)[role], action] as const),
  );

  it.each(cases)('%s — %s → %s', async (_name, role, expected, action) => {
    const room = await makeRoom(visibility);
    const before = await snapshot(room.chatId);
    expect(await action.run(people[role], room)).toBe(expected);
    if (!allowed(expected)) expect(await snapshot(room.chatId)).toEqual(before);
  });
});

describe('the ownerless general room', () => {
  it('everyone reads and writes; nobody moderates, edits settings or deletes it', async () => {
    const general = await db.chat.findUniqueOrThrow({ where: { nameKey: 'general' } });
    const msg = await db.message.create({
      data: { chatId: general.id, authorId: p.target.id, text: 'in general' },
    });
    const id = general.id;
    for (const a of [p.owner, p.admin, p.member]) {
      expect(await status(a.sid, 'GET', `/api/chats/${id}/messages`)).toBe(200);
      expect(await okSend(a, id)).toBe(true);
      expect(await okDelete(a, Number(msg.id))).toBe(false);
      expect(await status(a.sid, 'PATCH', `/api/rooms/${id}`, { description: 'x' })).toBe(403);
      expect(await status(a.sid, 'POST', `/api/rooms/${id}/bans`, { userId: p.target.id })).toBe(403);
      expect(await status(a.sid, 'PUT', `/api/rooms/${id}/admins/${p.target.id}`)).toBe(403);
      expect(await status(a.sid, 'DELETE', `/api/rooms/${id}`)).toBe(403);
    }
    expect(await db.message.count({ where: { id: msg.id, deletedAt: null } })).toBe(1);
  });
});

describe('DM permission matrix', () => {
  // alice and bob are the pair; carol is a third user. Their relationship is set up directly in the
  // database for each case, then the same DM (opened while they were friends) is exercised.
  let alice: Actor;
  let bob: Actor;
  let carol: Actor;

  beforeAll(() => {
    // Reuse the matrix users: fewer sign-ups (scrypt is slow on purpose).
    alice = p.member;
    bob = p.target;
    carol = p.outsider;
  });

  beforeEach(async () => {
    await db.chat.deleteMany({ where: { type: 'dm' } });
    await db.friendship.deleteMany();
    await db.userBan.deleteMany();
  });

  const pair = () => {
    const [low, high] = [alice.id, bob.id].sort((x, y) => x - y);
    return { userLowId: low!, userHighId: high! };
  };

  async function dmIn(state: 'friends' | 'not_friends' | 'alice_banned_bob' | 'bob_banned_alice') {
    await db.friendship.create({ data: pair() });
    const res = await req(alice.sid, 'POST', `/api/dms/${bob.id}`);
    expect(res.statusCode, res.body).toBe(200);
    const chatId = res.json<ChatSummary>().id;
    const msg = await db.message.create({ data: { chatId, authorId: alice.id, text: 'by alice' } });
    if (state !== 'friends') await db.friendship.deleteMany();
    if (state === 'alice_banned_bob') {
      await db.userBan.create({ data: { blockerId: alice.id, blockedId: bob.id } });
    }
    if (state === 'bob_banned_alice') {
      await db.userBan.create({ data: { blockerId: bob.id, blockedId: alice.id } });
    }
    return { chatId, messageId: Number(msg.id) };
  }

  it.each([
    ['friends', true],
    ['not_friends', false],
    ['alice_banned_bob', false],
    ['bob_banned_alice', false],
  ] as const)('%s: participants read; writing allowed only when active (%s)', async (state, active) => {
    const dm = await dmIn(state);
    for (const a of [alice, bob]) {
      expect(await status(a.sid, 'GET', `/api/chats/${dm.chatId}/messages`)).toBe(200);
      expect(await status(a.sid, 'GET', `/api/chats/${dm.chatId}/members`)).toBe(200);
      expect(await okSend(a, dm.chatId)).toBe(active);
      expect(await okRead(a, dm.chatId, dm.messageId)).toBe(true);
    }
    // The existing dialog still opens (read-only when frozen).
    expect(await status(bob.sid, 'POST', `/api/dms/${alice.id}`)).toBe(200);
    // The peer can neither edit nor delete alice's message; alice can only while active.
    expect(await okEdit(bob, dm.messageId)).toBe(false);
    expect(await okDelete(bob, dm.messageId)).toBe(false);
    expect(await okEdit(alice, dm.messageId, 'edited')).toBe(active);
    expect(await okDelete(alice, dm.messageId)).toBe(active);
    // Nobody leaves, joins, invites into, moderates or deletes a DM.
    for (const a of [alice, bob]) {
      expect(await status(a.sid, 'POST', `/api/rooms/${dm.chatId}/leave`)).toBe(404);
      expect(await status(a.sid, 'PATCH', `/api/rooms/${dm.chatId}`, { description: 'x' })).toBe(404);
      expect(await status(a.sid, 'POST', `/api/rooms/${dm.chatId}/bans`, { userId: carol.id })).toBe(404);
      expect(await status(a.sid, 'DELETE', `/api/rooms/${dm.chatId}`)).toBe(404);
    }
    expect(await db.chatMember.count({ where: { chatId: dm.chatId } })).toBe(2);
  });

  it.each(['friends', 'not_friends'] as const)('%s: a third user has no access at all', async (state) => {
    const dm = await dmIn(state);
    const before = await snapshot(dm.chatId);
    expect(await status(carol.sid, 'GET', `/api/chats/${dm.chatId}/messages`)).toBe(404);
    expect(await status(carol.sid, 'GET', `/api/chats/${dm.chatId}/members`)).toBe(404);
    expect(await status(carol.sid, 'POST', `/api/rooms/${dm.chatId}/join`)).toBe(404);
    expect(await okSend(carol, dm.chatId)).toBe(false);
    expect(await okRead(carol, dm.chatId, dm.messageId)).toBe(false);
    expect(await okEdit(carol, dm.messageId)).toBe(false);
    expect(await okDelete(carol, dm.messageId)).toBe(false);
    expect(await snapshot(dm.chatId)).toEqual(before);
  });

  it('a third user’s messages never reach the pair: live delivery is limited to members', async () => {
    const dm = await dmIn('friends');
    const leaked: MessageDto[] = [];
    const onMessage = (m: MessageDto) => leaked.push(m);
    carol.socket.on('message:new', onMessage);
    const got = new Promise<MessageDto>((resolve) => bob.socket.once('message:new', resolve));
    // Bob's socket connected before the DM existed; it is subscribed when the DM is created.
    expect(await okSend(alice, dm.chatId, 'private words')).toBe(true);
    expect(await got).toMatchObject({ chatId: dm.chatId, text: 'private words' });
    await new Promise((r) => setTimeout(r, 100));
    carol.socket.off('message:new', onMessage);
    expect(leaked.filter((m) => m.chatId === dm.chatId)).toEqual([]);
  });

  it('starting a new DM needs friendship and no ban either way', async () => {
    expect(await status(alice.sid, 'POST', `/api/dms/${bob.id}`)).toBe(403); // strangers
    await db.friendship.create({ data: pair() });
    await db.userBan.create({ data: { blockerId: bob.id, blockedId: alice.id } });
    expect(await status(alice.sid, 'POST', `/api/dms/${bob.id}`)).toBe(403);
    expect(await status(bob.sid, 'POST', `/api/dms/${alice.id}`)).toBe(403);
    await db.userBan.deleteMany();
    expect(await status(alice.sid, 'POST', `/api/dms/${bob.id}`)).toBe(200);
  });
});

describe('signed-out requests', () => {
  it.each([
    ['GET', '/api/auth/me'],
    ['GET', '/api/chats'],
    ['GET', '/api/chats/1/messages'],
    ['GET', '/api/chats/1/members'],
    ['GET', '/api/rooms'],
    ['POST', '/api/rooms'],
    ['PATCH', '/api/rooms/1'],
    ['DELETE', '/api/rooms/1'],
    ['POST', '/api/rooms/1/join'],
    ['POST', '/api/rooms/1/leave'],
    ['POST', '/api/rooms/1/invitations'],
    ['GET', '/api/rooms/1/bans'],
    ['POST', '/api/rooms/1/bans'],
    ['DELETE', '/api/rooms/1/bans/1'],
    ['PUT', '/api/rooms/1/admins/1'],
    ['DELETE', '/api/rooms/1/admins/1'],
    ['GET', '/api/invitations'],
    ['POST', '/api/invitations/1/accept'],
    ['POST', '/api/invitations/1/decline'],
    ['GET', '/api/friends'],
    ['POST', '/api/friends/requests'],
    ['POST', '/api/friends/requests/1/accept'],
    ['DELETE', '/api/friends/requests/1'],
    ['DELETE', '/api/friends/1'],
    ['GET', '/api/user-bans'],
    ['PUT', '/api/user-bans/1'],
    ['DELETE', '/api/user-bans/1'],
    ['POST', '/api/dms/1'],
  ] as const)('%s %s → 401', async (method, path) => {
    expect(await status(null, method, path, method === 'GET' ? undefined : {})).toBe(401);
  });

  it('a revoked session is refused like no session', async () => {
    const sid = await signUp(app, 'shortlived');
    await req(sid, 'POST', '/api/auth/logout');
    expect(await status(sid, 'GET', '/api/chats')).toBe(401);
    await expect(connectSocket(url, sid)).rejects.toThrow('unauthorized');
  });
});
