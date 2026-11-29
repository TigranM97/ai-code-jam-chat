import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { describeUserAgent, type RevokeSessionsResponse, type SessionsResponse } from '@chat/shared';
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
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const CHROME_WIN =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';

async function login(username: string, userAgent: string, keepSignedIn = false): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'user-agent': userAgent, 'x-forwarded-for': '203.0.113.7' },
    payload: { email: `${username}@example.com`, password: 'Password-123', keepSignedIn },
  });
  const sid = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value;
  if (!sid) throw new Error(`login failed: ${res.statusCode}`);
  return sid;
}

const list = (sid: string) =>
  app.inject({ method: 'GET', url: '/api/sessions', cookies: { [SESSION_COOKIE]: sid } });

const revoke = (sid: string, ids: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/sessions/revoke',
    cookies: { [SESSION_COOKIE]: sid },
    payload: { ids },
  });

const me = (sid: string) =>
  app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: sid } });

async function open(sid: string): Promise<ClientSocket> {
  const s = await connectSocket(url, sid);
  sockets.push(s);
  return s;
}

describe('GET /api/sessions', () => {
  it('lists only my live sessions, with browser/IP details and the current one marked', async () => {
    const first = await signUp(app, 'alice');
    const chrome = await login('alice', CHROME_WIN, true);
    const firefox = await login('alice', FIREFOX_LINUX);
    await signUp(app, 'bob');
    const expired = await login('alice', 'curl/8.0');
    await db.session.updateMany({
      where: { userAgent: 'curl/8.0' },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await me(expired)).statusCode).toBe(401);

    const res = await list(chrome);
    expect(res.statusCode).toBe(200);
    const { sessions } = res.json<SessionsResponse>();
    expect(sessions).toHaveLength(3); // signup + 2 logins; bob's and the expired one are not listed
    const current = sessions.filter((s) => s.current);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ userAgent: CHROME_WIN, ip: '203.0.113.7', persistent: true });
    expect(sessions.find((s) => s.userAgent === FIREFOX_LINUX)).toMatchObject({
      current: false,
      persistent: false,
    });
    for (const s of sessions) {
      expect(Date.parse(s.createdAt)).not.toBeNaN();
      expect(Date.parse(s.lastSeenAt)).not.toBeNaN();
      expect(Date.parse(s.expiresAt)).toBeGreaterThan(Date.now());
    }

    // Each session sees itself as current.
    const fromFirefox = (await list(firefox)).json<SessionsResponse>().sessions;
    expect(fromFirefox.find((s) => s.current)?.userAgent).toBe(FIREFOX_LINUX);
    expect((await list(first)).json<SessionsResponse>().sessions).toHaveLength(3);
  });

  it('requires a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/sessions' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: '/api/sessions/revoke', payload: { ids: [1] } })).statusCode,
    ).toBe(401);
  });
});

describe('POST /api/sessions/revoke', () => {
  it('signs out selected sessions, disconnects their sockets and leaves the rest alone', async () => {
    const a = await signUp(app, 'carol');
    const b = await login('carol', CHROME_WIN);
    const c = await login('carol', FIREFOX_LINUX);
    const ids = Object.fromEntries(
      (await list(a)).json<SessionsResponse>().sessions.map((s) => [s.userAgent ?? 'none', s.id]),
    );

    const [sa, sb, sc] = await Promise.all([open(a), open(b), open(c)]);
    const endedB = new Promise<void>((resolve) => sb.once('session:ended', resolve));
    const goneB = new Promise<string>((resolve) => sb.once('disconnect', resolve));
    const changedA = new Promise<void>((resolve) => sa.once('sessions:changed', resolve));

    const res = await revoke(a, [ids[CHROME_WIN]]);
    expect(res.statusCode).toBe(200);
    expect(res.json<RevokeSessionsResponse>()).toEqual({ revoked: 1, signedOut: false });
    expect(res.cookies.find((ck) => ck.name === SESSION_COOKIE)).toBeUndefined();
    await endedB;
    expect(await goneB).toBe('io server disconnect');
    await changedA;

    expect((await me(b)).statusCode).toBe(401);
    expect((await me(a)).statusCode).toBe(200);
    expect((await me(c)).statusCode).toBe(200);
    expect(sa.connected).toBe(true);
    expect(sc.connected).toBe(true);
    // A revoked cookie can't open a new socket either.
    await expect(connectSocket(url, b)).rejects.toThrow('unauthorized');

    const left = (await list(a)).json<SessionsResponse>().sessions.map((s) => s.userAgent);
    expect(left).not.toContain(CHROME_WIN);
    expect(left).toHaveLength(2);
  });

  it('revoking the current session signs this browser out and clears its cookie', async () => {
    const a = await signUp(app, 'dave');
    const b = await login('dave', CHROME_WIN);
    const sessions = (await list(a)).json<SessionsResponse>().sessions;
    const all = sessions.map((s) => s.id);

    const res = await revoke(a, all);
    expect(res.json<RevokeSessionsResponse>()).toEqual({ revoked: 2, signedOut: true });
    const cookie = res.cookies.find((ck) => ck.name === SESSION_COOKIE);
    expect(cookie?.value).toBe('');
    expect((await me(a)).statusCode).toBe(401);
    expect((await me(b)).statusCode).toBe(401);
    expect(await db.session.count()).toBe(0);
  });

  it("ignores other users' sessions and unknown ids", async () => {
    const erin = await signUp(app, 'erin');
    const frank = await signUp(app, 'frank');
    const frankId = (await list(frank)).json<SessionsResponse>().sessions[0]!.id;
    const frankSocket = await open(frank);

    const res = await revoke(erin, [frankId, 999_999]);
    expect(res.statusCode).toBe(200);
    expect(res.json<RevokeSessionsResponse>()).toEqual({ revoked: 0, signedOut: false });
    expect((await me(frank)).statusCode).toBe(200);
    expect(frankSocket.connected).toBe(true);
  });

  it('validates the body', async () => {
    const sid = await signUp(app, 'gina');
    for (const ids of [[], ['1'], [0], [1.5], 'x', Array.from({ length: 101 }, (_, i) => i + 1)]) {
      expect((await revoke(sid, ids)).statusCode, JSON.stringify(ids).slice(0, 20)).toBe(400);
    }
  });

  it('other tabs get sessions:changed on a new sign-in and on sign-out', async () => {
    const a = await signUp(app, 'hank');
    const s = await open(a);
    let changed = new Promise<void>((resolve) => s.once('sessions:changed', resolve));
    const b = await login('hank', CHROME_WIN);
    await changed;
    changed = new Promise<void>((resolve) => s.once('sessions:changed', resolve));
    await app.inject({ method: 'POST', url: '/api/auth/logout', cookies: { [SESSION_COOKIE]: b } });
    await changed;
  });
});

describe('describeUserAgent', () => {
  it.each([
    [CHROME_WIN, 'Chrome 131 on Windows'],
    [FIREFOX_LINUX, 'Firefox 133 on Linux'],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Safari 18 on macOS',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70',
      'Edge 131 on Windows',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Safari 18 on iOS',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Chrome 131 on Android',
    ],
    ['curl/8.0.1', 'curl'],
    [null, 'Unknown browser'],
    ['', 'Unknown browser'],
  ])('%s → %s', (ua, expected) => {
    expect(describeUserAgent(ua)).toBe(expected);
  });
});
