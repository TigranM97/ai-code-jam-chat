import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChatSummary, FriendsResponse, PresenceUpdate, UserBansResponse } from '@chat/shared';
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

const friends = async (sid: string) => (await req(sid, 'GET', '/api/friends')).json<FriendsResponse>();
const bans = async (sid: string) => (await req(sid, 'GET', '/api/user-bans')).json<UserBansResponse>().bans;
const ask = (sid: string, username: string) => req(sid, 'POST', '/api/friends/requests', { username });
const userId = async (username: string) => (await db.user.findUniqueOrThrow({ where: { username } })).id;

async function makeFriends(): Promise<[string, string]> {
  const sidA = await signUp(app, 'alice');
  const sidB = await signUp(app, 'bob');
  await ask(sidA, 'bob');
  await ask(sidB, 'alice');
  return [sidA, sidB];
}

describe('user-to-user ban', () => {
  it('ends the friendship, lists the ban, and blocks friend requests both ways', async () => {
    const [sidA, sidB] = await makeFriends();
    const bob = await userId('bob');

    expect((await req(sidA, 'PUT', `/api/user-bans/${bob}`)).statusCode).toBe(204);
    // Idempotent.
    expect((await req(sidA, 'PUT', `/api/user-bans/${bob}`)).statusCode).toBe(204);
    expect((await friends(sidA)).friends).toEqual([]);
    expect((await friends(sidB)).friends).toEqual([]);
    expect(await bans(sidA)).toMatchObject([{ user: { id: bob, username: 'bob' } }]);
    expect(await bans(sidB)).toEqual([]);

    expect((await ask(sidB, 'alice')).statusCode).toBe(403);
    expect((await ask(sidA, 'bob')).statusCode).toBe(403);

    // Lifting the ban doesn't restore the friendship, but requests work again.
    expect((await req(sidA, 'DELETE', `/api/user-bans/${bob}`)).statusCode).toBe(204);
    expect((await req(sidA, 'DELETE', `/api/user-bans/${bob}`)).statusCode).toBe(404);
    expect(await bans(sidA)).toEqual([]);
    expect((await friends(sidA)).friends).toEqual([]);
    expect((await ask(sidB, 'alice')).statusCode).toBe(201);
  });

  it('drops pending friend requests both ways', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    await signUp(app, 'carol');
    await ask(sidB, 'alice');
    await ask(sidA, 'carol');
    await req(sidA, 'PUT', `/api/user-bans/${await userId('bob')}`);
    expect(await friends(sidA)).toMatchObject({ incoming: [], outgoing: [{ user: { username: 'carol' } }] });
    expect((await friends(sidB)).outgoing).toEqual([]);
  });

  it('only the banner can lift a ban; the banned user cannot ban back to get around it', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const alice = await userId('alice');
    const bob = await userId('bob');
    await req(sidA, 'PUT', `/api/user-bans/${bob}`);
    expect((await req(sidB, 'DELETE', `/api/user-bans/${alice}`)).statusCode).toBe(404);
    // Bob may ban alice too; lifting his own ban leaves alice's in place.
    expect((await req(sidB, 'PUT', `/api/user-bans/${alice}`)).statusCode).toBe(204);
    expect((await req(sidB, 'DELETE', `/api/user-bans/${alice}`)).statusCode).toBe(204);
    expect((await ask(sidB, 'alice')).statusCode).toBe(403);
  });

  it('validates the target', async () => {
    const sidA = await signUp(app, 'alice');
    expect((await req(sidA, 'PUT', `/api/user-bans/${await userId('alice')}`)).statusCode).toBe(400);
    expect((await req(sidA, 'PUT', '/api/user-bans/999999')).statusCode).toBe(404);
    expect((await req(sidA, 'PUT', '/api/user-bans/abc')).statusCode).toBe(404);
  });

  it('blocks room invitations either way', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const room = (
      await req(sidA, 'POST', '/api/rooms', { name: 'Secret', visibility: 'private' })
    ).json<ChatSummary>();
    await req(sidB, 'PUT', `/api/user-bans/${await userId('alice')}`);
    const res = await req(sidA, 'POST', `/api/rooms/${room.id}/invitations`, { username: 'bob' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ fields: { username: "You can't invite this user" } });
    expect(await db.roomInvitation.count()).toBe(0);
  });

  it('stops presence updates between former friends live', async () => {
    const [sidA, sidB] = await makeFriends();
    const bob = await userId('bob');
    await db.chatMember.deleteMany({});
    const aliceTab = await connectSocket(url, sidA);
    sockets.push(aliceTab);

    const changed = new Promise<void>((resolve) => aliceTab.once('friends:changed', () => resolve()));
    await req(sidB, 'PUT', `/api/user-bans/${await userId('alice')}`);
    await changed;

    const heard: PresenceUpdate[] = [];
    aliceTab.on('presence:update', (u) => heard.push(u));
    sockets.push(await connectSocket(url, sidB));
    await new Promise((r) => setTimeout(r, 200));
    expect(heard.filter((u) => u.userId === bob)).toEqual([]);
  });
});
