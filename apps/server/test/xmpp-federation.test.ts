import net from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { xml } from '@xmpp/client';
import type { XmppDashboard } from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import { createDb } from '../src/db.js';
import { dialbackKey } from '../src/xmpp/s2s.js';
import { testDatabaseUrl } from './prepare-db.js';
import {
  createTestDb,
  createXmppTestApp,
  nextStanza,
  resetDb,
  signUp,
  testXmppConfig,
  xmppClient,
  type XmppClient,
} from './helpers.js';

// Two complete servers in one process, each with its own database, federating over S2S.
const dbA = createTestDb();
const dbB = createDb(testDatabaseUrl('chat_test_b'));
type Server = Awaited<ReturnType<typeof createXmppTestApp>> & { domain: string };
let A: Server;
let B: Server;
const clients: XmppClient[] = [];

beforeAll(async () => {
  A = {
    ...(await createXmppTestApp(dbA, testXmppConfig('a.test', { s2s: true }), { admins: ['root'] })),
    domain: 'a.test',
  };
  B = {
    ...(await createXmppTestApp(dbB, testXmppConfig('b.test', { s2s: true }), { admins: ['root'] })),
    domain: 'b.test',
  };
  // Like XMPP_PEERS in compose: where each server finds the other's S2S port.
  A.app.xmpp!.config.peers.set('b.test', { host: '127.0.0.1', port: B.s2sPort! });
  B.app.xmpp!.config.peers.set('a.test', { host: '127.0.0.1', port: A.s2sPort! });
});
beforeEach(async () => {
  await Promise.all([resetDb(dbA), resetDb(dbB)]);
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop().catch(() => undefined)));
});
afterAll(async () => {
  await Promise.all([A.app.close(), B.app.close()]);
  await Promise.all([dbA.$disconnect(), dbB.$disconnect()]);
});

const connect = async (s: Server, username: string) => {
  const c = await xmppClient(s.c2sPort, s.domain, username);
  clients.push(c);
  await c.send(xml('presence'));
  return c;
};
const chat = (c: XmppClient, to: string, body: string, id = `m${Math.random()}`) =>
  c.send(xml('message', { to, type: 'chat', id }, xml('body', {}, body)));
const dashboard = async (s: Server, sid: string) => {
  const d = (
    await s.app.inject({ method: 'GET', url: '/api/admin/xmpp', cookies: { [SESSION_COOKIE]: sid } })
  ).json<XmppDashboard>();
  if (!d.enabled) throw new Error('xmpp disabled');
  return d;
};

describe('XMPP federation (A ↔ B)', () => {
  it('delivers messages A → B and back, in order, and both dashboards count them', async () => {
    const rootA = await signUp(A.app, 'root');
    const rootB = await signUp(B.app, 'root');
    await signUp(A.app, 'alice');
    await signUp(B.app, 'carol');
    const alice = await connect(A, 'alice');
    const carol = await connect(B, 'carol');

    const atCarol: string[] = [];
    const tenAtCarol = new Promise<void>((resolve) =>
      carol.on('stanza', (el) => {
        if (!el.is('message') || !el.getChild('body')) return;
        expect(el.attrs.from).toMatch(/^alice@a\.test\//);
        atCarol.push(el.getChildText('body')!);
        if (atCarol.length === 10) resolve();
      }),
    );
    for (let i = 1; i <= 10; i++) await chat(alice, 'carol@b.test', `a${i}`);
    await tenAtCarol;
    expect(atCarol).toEqual(Array.from({ length: 10 }, (_, i) => `a${i + 1}`));

    const reply = nextStanza(alice, (el) => el.is('message') && el.getChildText('body') === 'hi from B');
    await chat(carol, 'alice@a.test', 'hi from B');
    expect((await reply).attrs.from).toMatch(/^carol@b\.test\//);

    const dA = await dashboard(A, rootA);
    const dB = await dashboard(B, rootB);
    expect(dA.peers.find((p) => p.domain === 'b.test')).toMatchObject({
      messagesOut: 10,
      messagesIn: 1,
      dialbackVerified: 2,
    });
    expect(dB.peers.find((p) => p.domain === 'a.test')).toMatchObject({
      messagesOut: 1,
      messagesIn: 10,
      dialbackVerified: 2,
    });
    expect(dA.links.map((l) => [l.direction, l.peer, l.state]).sort()).toEqual([
      ['in', 'b.test', 'established'],
      ['out', 'b.test', 'established'],
    ]);
    const minute = dA.traffic.at(-1)!;
    expect(minute.messagesOut).toBeGreaterThanOrEqual(10);
    // Federated messages are XMPP-only: nothing is stored in either app's database.
    expect(await dbA.message.count()).toBe(0);
    expect(await dbB.message.count()).toBe(0);
  });

  it('bounces a message to a remote user who is not connected', async () => {
    await signUp(A.app, 'alice');
    const alice = await connect(A, 'alice');
    const bounce = nextStanza(alice, (el) => el.attrs.id === 'lost' && el.attrs.type === 'error');
    await chat(alice, 'nobody@b.test', 'anyone?', 'lost');
    const err = await bounce;
    expect(err.attrs.from).toBe('nobody@b.test');
    expect(err.getChild('error')!.getChild('service-unavailable')).toBeTruthy();
  });

  it('bounces a message to an unreachable server', async () => {
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    A.app.xmpp!.config.peers.set('down.test', { host: '127.0.0.1', port });

    await signUp(A.app, 'alice');
    const alice = await connect(A, 'alice');
    const bounce = nextStanza(alice, (el) => el.attrs.id === 'down' && el.attrs.type === 'error');
    await chat(alice, 'someone@down.test', 'hello?', 'down');
    expect((await bounce).getChild('error')!.getChild('remote-server-not-found')).toBeTruthy();
  });

  it('refuses a server that fakes its domain (wrong dialback key) or skips dialback', async () => {
    await signUp(B.app, 'carol');
    const carol = await connect(B, 'carol');
    let leaked = false;
    carol.on('stanza', (el) => {
      if (el.is('message')) leaked = true;
    });

    const talk = (lines: (id: string) => string[], until: RegExp) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(B.s2sPort!, '127.0.0.1');
        let data = '';
        let sent = false;
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`timeout; got: ${data}`));
        }, 3_000);
        socket.on('data', (chunk) => {
          data += chunk.toString();
          const id = /<stream:stream[^>]* id='([^']+)'/.exec(data)?.[1];
          if (id && !sent && data.includes('</stream:features>')) {
            sent = true;
            for (const l of lines(id)) socket.write(l);
          }
          if (until.test(data)) {
            clearTimeout(timer);
            socket.destroy();
            resolve(data);
          }
        });
        socket.write(
          "<?xml version='1.0'?><stream:stream xmlns='jabber:server' xmlns:db='jabber:server:dialback' " +
            "xmlns:stream='http://etherx.jabber.org/streams' from='a.test' to='b.test' version='1.0'>",
        );
      });

    // Wrong key: B asks A (the real a.test), which doesn't confirm it.
    const forged = await talk(
      (id) => [
        `<db:result from='a.test' to='b.test'>${dialbackKey('guess', 'b.test', 'a.test', id)}</db:result>`,
      ],
      /type=["']invalid/,
    );
    expect(forged).toMatch(/<db:result[^>]*type=["']invalid/);

    // No dialback at all: the first stanza ends the stream.
    const skipped = await talk(
      () => ["<message from='mallory@a.test' to='carol@b.test' type='chat'><body>hi</body></message>"],
      /not-authorized/,
    );
    expect(skipped).toMatch(/<stream:error><not-authorized/);
    await new Promise((r) => setTimeout(r, 100));
    expect(leaked).toBe(false);
  });
});
