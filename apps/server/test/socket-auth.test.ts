import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { io as connect } from 'socket.io-client';
import { SOCKET_UNAUTHORIZED } from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import {
  createTestApp,
  createTestDb,
  listen,
  resetDb,
  signUp as register,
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

const signUp = (username: string) => register(app, username);

function open(sid?: string): ClientSocket {
  const s: ClientSocket = connect(url, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: sid ? { cookie: `${SESSION_COOKIE}=${sid}` } : {},
  });
  sockets.push(s);
  return s;
}

function outcome(s: ClientSocket): Promise<'connected' | string> {
  return new Promise((resolve) => {
    s.once('connect', () => resolve('connected'));
    s.once('connect_error', (err) => resolve(err.message));
  });
}

describe('Socket.IO cookie auth', () => {
  it('accepts a connection with a valid session cookie', async () => {
    const sid = await signUp('alice');
    expect(await outcome(open(sid))).toBe('connected');
  });

  it('rejects connections without a cookie or with an invalid/expired session', async () => {
    expect(await outcome(open())).toBe(SOCKET_UNAUTHORIZED);
    expect(await outcome(open('bogus'))).toBe(SOCKET_UNAUTHORIZED);

    const sid = await signUp('bob');
    await db.session.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await outcome(open(sid))).toBe(SOCKET_UNAUTHORIZED);
  });

  it('signing out disconnects that session’s sockets only', async () => {
    const sidA = await signUp('carol');
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'carol@example.com', password: 'Password-123' },
    });
    const sidB = login.cookies.find((c) => c.name === SESSION_COOKIE)!.value;

    const a = open(sidA);
    const b = open(sidB);
    // Listen on both before awaiting either, or b may connect before its listener exists.
    expect(await Promise.all([outcome(a), outcome(b)])).toEqual(['connected', 'connected']);

    const ended = new Promise<string>((resolve) => a.once('disconnect', resolve));
    await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { [SESSION_COOKIE]: sidA },
    });
    expect(await ended).toBe('io server disconnect');
    expect(b.connected).toBe(true);
  });
});

describe('sliding session expiry', () => {
  it('pushes expiry forward and re-issues a persistent cookie when the session is used', async () => {
    await signUp('dave');
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'dave@example.com', password: 'Password-123', keepSignedIn: true },
    });
    const sid = login.cookies.find((c) => c.name === SESSION_COOKIE)!.value;

    // Pretend the session was last used 10 days ago and expires in 20.
    const day = 24 * 3600 * 1000;
    await db.session.updateMany({
      where: { persistent: true },
      data: {
        lastSeenAt: new Date(Date.now() - 10 * day),
        expiresAt: new Date(Date.now() + 20 * day),
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { [SESSION_COOKIE]: sid },
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie?.value).toBe(sid);
    expect(cookie?.expires?.getTime()).toBeGreaterThan(Date.now() + 29 * day);

    const row = await db.session.findFirstOrThrow({ where: { persistent: true } });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * day);
    expect(Date.now() - row.lastSeenAt.getTime()).toBeLessThan(60_000);
  });

  it('does not touch a recently used session', async () => {
    const sid = await signUp('erin');
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { [SESSION_COOKIE]: sid },
    });
    expect(res.cookies).toHaveLength(0);
  });
});
