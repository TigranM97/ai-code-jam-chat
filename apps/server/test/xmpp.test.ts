import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { xml } from '@xmpp/client';
import type {
  Ack,
  ChatListResponse,
  HistoryResponse,
  MessageDto,
  PresenceUpdate,
  XmppDashboard,
} from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import {
  connectSocket,
  createTestDb,
  createXmppTestApp,
  nextStanza,
  resetDb,
  signUp,
  testXmppConfig,
  xmppClient,
  type ClientSocket,
  type XmppClient,
} from './helpers.js';

const DOMAIN = 'a.test';
const db = createTestDb();
let app: FastifyInstance;
let url: string;
let port: number;
const sockets: ClientSocket[] = [];
const clients: XmppClient[] = [];

beforeAll(async () => {
  ({ app, url, c2sPort: port } = await createXmppTestApp(db, testXmppConfig(DOMAIN), { admins: ['root'] }));
});
beforeEach(() => resetDb(db));
afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await Promise.all(clients.splice(0).map((c) => c.stop().catch(() => undefined)));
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
const web = async (sid: string) => {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
};
const xmpp = async (username: string, opts: { password?: string; resource?: string } = {}) => {
  const c = await xmppClient(port, DOMAIN, username, opts);
  clients.push(c);
  return c;
};
const online = (c: XmppClient) => c.send(xml('presence'));
const chat = (c: XmppClient, to: string, body: string, id = `m${Math.random()}`) =>
  c.send(xml('message', { to, type: 'chat', id }, xml('body', {}, body)));

async function friends(a = 'alice', b = 'bob') {
  const sidA = await signUp(app, a);
  const sidB = await signUp(app, b);
  await req(sidA, 'POST', '/api/friends/requests', { username: b });
  await req(sidB, 'POST', '/api/friends/requests', { username: a });
  return { sidA, sidB, a: await userId(a), b: await userId(b) };
}

function nextWebMessage(s: ClientSocket): Promise<MessageDto> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message:new')), 3_000);
    s.once('message:new', (m) => {
      clearTimeout(timer);
      resolve(m);
    });
  });
}

function nextPresence(s: ClientSocket, userId: number, status: PresenceUpdate['status']): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${status} update`)), 3_000);
    const on = (u: PresenceUpdate) => {
      if (u.userId !== userId || u.status !== status) return;
      clearTimeout(timer);
      s.off('presence:update', on);
      resolve();
    };
    s.on('presence:update', on);
  });
}

describe('XMPP sign-in', () => {
  it('accepts the app username + password (any case) and binds the requested resource', async () => {
    await signUp(app, 'Alice');
    const c = await xmpp('alice', { resource: 'laptop' });
    expect(c.jid?.toString()).toBe(`alice@${DOMAIN}/laptop`);
  });

  it('refuses a wrong password or an unknown user', async () => {
    await signUp(app, 'alice');
    await expect(xmppClient(port, DOMAIN, 'alice', { password: 'nope' })).rejects.toThrow(/not-authorized/);
    await expect(xmppClient(port, DOMAIN, 'ghost')).rejects.toThrow(/not-authorized/);
  });

  it('gives a second connection with the same resource a unique one', async () => {
    await signUp(app, 'alice');
    const one = await xmpp('alice', { resource: 'phone' });
    const two = await xmpp('alice', { resource: 'phone' });
    expect(one.jid?.toString()).toBe(`alice@${DOMAIN}/phone`);
    expect(two.jid?.resource).toMatch(/^phone-[0-9a-f]{6}$/);
  });

  it('returns the friends as the roster and answers pings', async () => {
    await friends('alice', 'Bob');
    await signUp(app, 'carol');
    const c = await xmpp('alice');
    const res = await c.iqCaller.get(xml('query', { xmlns: 'jabber:iq:roster' }));
    const items = res.getChildren('item');
    expect(items.map((i) => [i.attrs.jid, i.attrs.name, i.attrs.subscription])).toEqual([
      [`bob@${DOMAIN}`, 'Bob', 'both'],
    ]);
    const pong = await c.iqCaller.request(
      xml('iq', { type: 'get' }, xml('ping', { xmlns: 'urn:xmpp:ping' })),
    );
    expect(pong.attrs.type).toBe('result');
  });

  it('ends the XMPP connection when the password changes', async () => {
    const sid = await signUp(app, 'alice');
    const c = await xmpp('alice');
    const closed = new Promise<void>((resolve) => c.once('disconnect', () => resolve()));
    const res = await req(sid, 'POST', '/api/auth/password', {
      currentPassword: 'Password-123',
      newPassword: 'Another-pass-1',
    });
    expect(res.statusCode).toBe(200);
    await closed;
  });
});

describe('XMPP ↔ web messaging', () => {
  it('an XMPP message to a friend lands in their DM and reaches the web app', async () => {
    const { sidB, a } = await friends();
    const bobWeb = await web(sidB);
    const alice = await xmpp('alice');
    const got = nextWebMessage(bobWeb);
    await chat(alice, `bob@${DOMAIN}`, 'hello from Gajim');
    const m = await got;
    expect(m.text).toBe('hello from Gajim');
    expect(m.author).toEqual({ id: a, username: 'alice' });

    const dm = (await req(sidB, 'GET', '/api/chats'))
      .json<ChatListResponse>()
      .chats.find((c) => c.type === 'dm');
    expect(dm?.dm?.peer?.username).toBe('alice');
    const history = (await req(sidB, 'GET', `/api/chats/${dm!.id}/messages`)).json<HistoryResponse>();
    expect(history.messages.map((x) => x.text)).toEqual(['hello from Gajim']);
  });

  it('a web message in a DM reaches the other user’s XMPP clients, in order', async () => {
    const { sidA, b } = await friends();
    const dm = (await req(sidA, 'POST', `/api/dms/${b}`)).json<{ id: number }>();
    const aliceWeb = await web(sidA);
    const bob = await xmpp('bob');
    const received: string[] = [];
    const all = new Promise<void>((resolve) => {
      bob.on('stanza', (el) => {
        if (!el.is('message') || !el.getChild('body')) return;
        expect(el.attrs.from).toBe(`alice@${DOMAIN}/web`);
        expect(el.attrs.type).toBe('chat');
        received.push(el.getChildText('body')!);
        if (received.length === 5) resolve();
      });
    });
    for (let i = 1; i <= 5; i++) {
      const ack: Ack<MessageDto> = await aliceWeb
        .timeout(5000)
        .emitWithAck('message:send', { chatId: dm.id, text: `m${i}` });
      expect(ack.ok).toBe(true);
    }
    await all;
    expect(received).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('XMPP clients talk to each other through the DM; the sender’s other client gets a carbon', async () => {
    await friends();
    const alice = await xmpp('alice', { resource: 'desk' });
    const alicePhone = await xmpp('alice', { resource: 'phone' });
    await alicePhone.iqCaller.set(xml('enable', { xmlns: 'urn:xmpp:carbons:2' }));
    const bob = await xmpp('bob');
    const got = nextStanza(bob, (el) => el.is('message') && el.getChildText('body') === 'hi bob');
    const carbon = nextStanza(
      alicePhone,
      (el) => el.is('message') && !!el.getChild('sent', 'urn:xmpp:carbons:2'),
    );
    await chat(alice, `bob@${DOMAIN}`, 'hi bob');
    expect((await got).attrs.from).toBe(`alice@${DOMAIN}/desk`);
    const inner = (await carbon).getChild('sent')!.getChild('forwarded')!.getChild('message')!;
    expect(inner.attrs.to).toBe(`bob@${DOMAIN}`);
    expect(inner.getChildText('body')).toBe('hi bob');
  });

  it('refuses messages to non-friends, unknown users and over the size limit; nothing is stored', async () => {
    await signUp(app, 'alice');
    await signUp(app, 'stranger');
    await friends('carol', 'dave');
    const alice = await xmpp('alice');
    const err = (id: string) => nextStanza(alice, (el) => el.attrs.id === id && el.attrs.type === 'error');

    let e = err('x1');
    await chat(alice, `stranger@${DOMAIN}`, 'hi', 'x1');
    expect((await e).getChild('error')!.getChild('forbidden')).toBeTruthy();

    e = err('x2');
    await chat(alice, `nobody@${DOMAIN}`, 'hi', 'x2');
    expect((await e).getChild('error')!.getChild('item-not-found')).toBeTruthy();

    const carol = await xmpp('carol');
    const big = nextStanza(carol, (el) => el.attrs.id === 'x3' && el.attrs.type === 'error');
    await chat(carol, `dave@${DOMAIN}`, 'é'.repeat(1600), 'x3');
    expect((await big).getChild('error')!.getChild('not-acceptable')).toBeTruthy();

    e = err('x4');
    await alice.send(
      xml('message', { to: `alice@${DOMAIN}`, type: 'groupchat', id: 'x4' }, xml('body', {}, 'x')),
    );
    expect((await e).getChild('error')!.getChild('feature-not-implemented')).toBeTruthy();
    expect(await db.message.count()).toBe(0);
  });

  it('a user ban freezes the DM for XMPP too and removes the contact from the roster', async () => {
    const { sidB, a } = await friends();
    const alice = await xmpp('alice');
    await chat(alice, `bob@${DOMAIN}`, 'before');
    await expect.poll(() => db.message.count()).toBe(1);

    const push = nextStanza(
      alice,
      (el) => el.is('iq') && el.attrs.type === 'set' && !!el.getChild('query', 'jabber:iq:roster'),
    );
    expect((await req(sidB, 'PUT', `/api/user-bans/${a}`)).statusCode).toBe(204);
    const item = (await push).getChild('query')!.getChild('item')!;
    expect(item.attrs).toMatchObject({ jid: `bob@${DOMAIN}`, subscription: 'remove' });

    const e = nextStanza(alice, (el) => el.attrs.id === 'after' && el.attrs.type === 'error');
    await chat(alice, `bob@${DOMAIN}`, 'after', 'after');
    const error = (await e).getChild('error')!;
    expect(error.getChild('forbidden')).toBeTruthy();
    expect(error.getChildText('text')).toMatch(/blocked contact/i);
    expect(await db.message.count()).toBe(1);
  });

  it('a new friendship is pushed into the roster', async () => {
    const sidA = await signUp(app, 'alice');
    const sidB = await signUp(app, 'bob');
    const alice = await xmpp('alice');
    const push = nextStanza(
      alice,
      (el) => el.is('iq') && el.attrs.type === 'set' && !!el.getChild('query', 'jabber:iq:roster'),
    );
    await req(sidA, 'POST', '/api/friends/requests', { username: 'bob' });
    await req(sidB, 'POST', '/api/friends/requests', { username: 'alice' });
    const item = (await push).getChild('query')!.getChild('item')!;
    expect(item.attrs).toMatchObject({ jid: `bob@${DOMAIN}`, subscription: 'both' });
  });
});

describe('XMPP presence', () => {
  it('an XMPP client shows up online / AFK / offline for web friends', async () => {
    const { sidB, a } = await friends();
    const bobWeb = await web(sidB);
    const alice = await xmpp('alice');

    let p = nextPresence(bobWeb, a, 'online');
    await online(alice);
    await p;

    p = nextPresence(bobWeb, a, 'afk');
    await alice.send(xml('presence', {}, xml('show', {}, 'away')));
    await p;

    p = nextPresence(bobWeb, a, 'online');
    await alice.send(xml('presence'));
    await p;

    p = nextPresence(bobWeb, a, 'offline');
    await alice.stop();
    await p;
  });

  it('an XMPP client gets its friends’ current web presence and later changes', async () => {
    const { sidB } = await friends();
    await web(sidB); // bob is online in a browser
    const alice = await xmpp('alice');
    const initial = nextStanza(alice, (el) => el.is('presence') && el.attrs.from === `bob@${DOMAIN}/web`);
    await online(alice);
    const first = await initial;
    expect(first.attrs.type).toBeUndefined();

    const gone = nextStanza(alice, (el) => el.is('presence') && el.attrs.type === 'unavailable');
    for (const s of sockets.splice(0)) s.disconnect();
    expect((await gone).attrs.from).toBe(`bob@${DOMAIN}/web`);
  });
});

describe('XMPP admin dashboard', () => {
  it('is for admins only and lists client connections', async () => {
    const sidRoot = await signUp(app, 'root');
    const sidAlice = await signUp(app, 'alice');
    expect((await req(sidAlice, 'GET', '/api/admin/xmpp')).statusCode).toBe(403);
    const me = await req(sidRoot, 'GET', '/api/auth/me');
    expect(me.json<{ user: { isAdmin: boolean } }>().user.isAdmin).toBe(true);

    const alice = await xmpp('alice', { resource: 'gajim' });
    await online(alice);
    await expect
      .poll(async () => {
        const d = (await req(sidRoot, 'GET', '/api/admin/xmpp')).json<XmppDashboard>();
        return d.enabled ? d.clients.map((c) => [c.jid, c.state, c.presence]) : null;
      })
      .toEqual([[`alice@${DOMAIN}/gajim`, 'online', 'available']]);
    const d = (await req(sidRoot, 'GET', '/api/admin/xmpp')).json<XmppDashboard>();
    if (!d.enabled) throw new Error('disabled');
    expect(d.domain).toBe(DOMAIN);
    expect(d.totals).toMatchObject({ clientConnections: 1, onlineUsers: 1 });
    expect(d.totals.authSucceeded).toBeGreaterThan(0);
    expect(d.traffic).toHaveLength(30);
  });
});
