import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { FriendsResponse, PresenceUpdate } from '@chat/shared';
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

const req = (sid: string, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object) =>
  app.inject({ method, url: path, cookies: { [SESSION_COOKIE]: sid }, payload });

const friends = async (sid: string) => (await req(sid, 'GET', '/api/friends')).json<FriendsResponse>();
const ask = (sid: string, username: string, text?: string) =>
  req(sid, 'POST', '/api/friends/requests', { username, text });
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

function next<T = void>(s: ClientSocket, event: string, match?: (a: T) => boolean): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 2_000);
    const on = s as unknown as {
      on: (e: string, cb: (a: T) => void) => void;
      off: (e: string, cb: (a: T) => void) => void;
    };
    const cb = (arg: T) => {
      if (match && !match(arg)) return;
      clearTimeout(timer);
      on.off(event, cb);
      resolve(arg);
    };
    on.on(event, cb);
  });
}

describe('friend requests', () => {
  it('sends a request with a note; the recipient sees it and accepts', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const bobTab = await open(sidB);

    const notified = next(bobTab, 'friends:changed');
    const res = await ask(sidA, 'BOB', '  hi from #lobby  ');
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toEqual({ result: 'requested' });
    await notified;

    const a = await friends(sidA);
    expect(a.outgoing).toMatchObject([{ user: { username: 'bob' }, text: 'hi from #lobby' }]);
    const b = await friends(sidB);
    expect(b.friends).toEqual([]);
    expect(b.incoming).toMatchObject([{ user: { username: 'alice' }, text: 'hi from #lobby' }]);

    // Sending again is a no-op.
    expect((await ask(sidA, 'bob')).statusCode).toBe(201);
    expect(await db.friendRequest.count()).toBe(1);

    const accepted = await req(sidB, 'POST', `/api/friends/requests/${b.incoming[0]!.id}/accept`);
    expect(accepted.statusCode).toBe(204);
    expect((await friends(sidA)).friends).toMatchObject([{ username: 'bob', status: 'online' }]);
    const after = await friends(sidB);
    expect(after).toMatchObject({ incoming: [], outgoing: [], friends: [{ username: 'alice' }] });
    // alice has no open tab.
    expect(after.friends[0]!.status).toBe('offline');
  });

  it('a request without a note stores null', async () => {
    const sidA = await signUp(app, 'alice');
    await signUp(app, 'bob');
    await ask(sidA, 'bob', '   ');
    expect((await friends(sidA)).outgoing[0]!.text).toBeNull();
  });

  it('asking someone who already asked you makes you friends', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await ask(sidA, 'bob');
    const res = await ask(sidB, 'alice');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: 'friends' });
    expect(await db.friendRequest.count()).toBe(0);
    expect((await friends(sidA)).friends.map((f) => f.username)).toEqual(['bob']);
  });

  it('validates requests', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    expect((await ask(sidA, '')).statusCode).toBe(400);
    expect((await ask(sidA, 'bob', 'x'.repeat(301))).statusCode).toBe(400);
    const unknown = await ask(sidA, 'nobody');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ fields: { username: 'No user with that username' } });
    expect((await ask(sidA, 'ALICE')).statusCode).toBe(400);

    await ask(sidA, 'bob');
    await ask(sidB, 'alice');
    expect((await ask(sidA, 'bob')).statusCode).toBe(409);
  });

  it('user bans block requests either way', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await db.userBan.create({ data: { blockerId: await userId('alice'), blockedId: await userId('bob') } });
    expect((await ask(sidB, 'alice')).statusCode).toBe(403);
    expect((await ask(sidA, 'bob')).statusCode).toBe(403);
    expect(await db.friendRequest.count()).toBe(0);
  });

  it('the recipient declines and the sender cancels; nobody else can act', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const sidC = await signUp(app, 'carol');
    await ask(sidA, 'bob');
    let id = (await friends(sidB)).incoming[0]!.id;

    expect((await req(sidC, 'POST', `/api/friends/requests/${id}/accept`)).statusCode).toBe(404);
    expect((await req(sidC, 'DELETE', `/api/friends/requests/${id}`)).statusCode).toBe(404);
    // The sender can't accept their own request.
    expect((await req(sidA, 'POST', `/api/friends/requests/${id}/accept`)).statusCode).toBe(404);

    expect((await req(sidB, 'DELETE', `/api/friends/requests/${id}`)).statusCode).toBe(204);
    expect(await friends(sidA)).toMatchObject({ outgoing: [], friends: [] });
    expect((await req(sidB, 'POST', `/api/friends/requests/${id}/accept`)).statusCode).toBe(404);

    await ask(sidA, 'bob');
    id = (await friends(sidA)).outgoing[0]!.id;
    expect((await req(sidA, 'DELETE', `/api/friends/requests/${id}`)).statusCode).toBe(204);
    expect((await friends(sidB)).incoming).toEqual([]);
  });

  it('accepting is refused once a user ban exists', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await ask(sidA, 'bob');
    const id = (await friends(sidB)).incoming[0]!.id;
    await db.userBan.create({ data: { blockerId: await userId('alice'), blockedId: await userId('bob') } });
    expect((await req(sidB, 'POST', `/api/friends/requests/${id}/accept`)).statusCode).toBe(403);
    expect(await db.friendship.count()).toBe(0);
    expect(await db.friendRequest.count()).toBe(0);
  });
});

describe('friendship', () => {
  async function makeFriends(): Promise<[string, string]> {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await ask(sidA, 'bob');
    await ask(sidB, 'alice');
    return [sidA, sidB];
  }

  it('either side removes the friend', async () => {
    const [sidA, sidB] = await makeFriends();
    const bob = await userId('bob');
    const alice = await userId('alice');
    expect((await req(sidA, 'DELETE', `/api/friends/${bob}`)).statusCode).toBe(204);
    expect((await friends(sidA)).friends).toEqual([]);
    expect((await friends(sidB)).friends).toEqual([]);
    expect((await req(sidB, 'DELETE', `/api/friends/${alice}`)).statusCode).toBe(404);
    expect((await req(sidB, 'DELETE', '/api/friends/abc')).statusCode).toBe(404);
  });

  it('friends hear each other’s presence without sharing a chat; removal stops it', async () => {
    const [sidA, sidB] = await makeFriends();
    const bob = await userId('bob');
    // Neither shares a chat any more.
    await db.chatMember.deleteMany({});
    const aliceTab = await open(sidA);

    const online = next<PresenceUpdate>(aliceTab, 'presence:update', (u) => u.userId === bob);
    const bobTab = await open(sidB);
    expect(await online).toEqual({ userId: bob, status: 'online' });

    const offline = next<PresenceUpdate>(aliceTab, 'presence:update', (u) => u.userId === bob);
    bobTab.disconnect();
    expect(await offline).toEqual({ userId: bob, status: 'offline' });

    const changed = next(aliceTab, 'friends:changed');
    await req(sidA, 'DELETE', `/api/friends/${bob}`);
    await changed;
    const heard: PresenceUpdate[] = [];
    aliceTab.on('presence:update', (u) => heard.push(u));
    await open(sidB);
    await new Promise((r) => setTimeout(r, 200));
    expect(heard).toEqual([]);
  });

  it('a new friendship subscribes already open tabs live', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await db.chatMember.deleteMany({});
    const bob = await userId('bob');
    const aliceTab = await open(sidA);
    const bobTab = await open(sidB);

    await ask(sidA, 'bob');
    const changed = next(aliceTab, 'friends:changed');
    await ask(sidB, 'alice');
    await changed;

    const offline = next<PresenceUpdate>(aliceTab, 'presence:update', (u) => u.userId === bob);
    bobTab.disconnect();
    expect(await offline).toEqual({ userId: bob, status: 'offline' });
  });
});
