import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { ApiError, AuthResponse } from '@chat/shared';
import { hashToken, SESSION_COOKIE } from '../src/auth/sessions.js';
import { createTestApp, createTestDb, resetDb } from './helpers.js';

const db = createTestDb();
let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp(db);
});
beforeEach(() => resetDb(db));
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const alice = { email: 'Alice@Example.com', username: 'alice', password: 'Correct-horse1' };

function register(body: Record<string, unknown> = alice) {
  return app.inject({ method: 'POST', url: '/api/auth/register', payload: body });
}
function login(body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: body });
}
function sidOf(res: LightMyRequestResponse) {
  const c = res.cookies.find((c) => c.name === SESSION_COOKIE);
  if (!c) throw new Error('no session cookie');
  return c;
}
function me(sid?: string) {
  return app.inject({
    method: 'GET',
    url: '/api/auth/me',
    cookies: sid ? { [SESSION_COOKIE]: sid } : {},
  });
}

describe('POST /api/auth/register', () => {
  it('creates the user, hashes the password and signs in', async () => {
    const res = await register();
    expect(res.statusCode).toBe(201);
    const { user } = res.json<AuthResponse>();
    expect(user).toMatchObject({ email: 'alice@example.com', username: 'alice' });

    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.passwordHash).toMatch(/^scrypt\$/);
    expect(row.passwordHash).not.toContain(alice.password);

    const cookie = sidOf(res);
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.expires).toBeUndefined(); // browser-session cookie
    expect((await me(cookie.value)).json<AuthResponse>().user.id).toBe(user.id);
  });

  it('rejects a duplicate email (case-insensitive)', async () => {
    await register();
    const res = await register({ ...alice, email: 'ALICE@example.com', username: 'other' });
    expect(res.statusCode).toBe(409);
    expect(res.json<ApiError>().fields).toEqual({ email: 'Email is already registered' });
  });

  it('rejects a duplicate username (case-insensitive)', async () => {
    await register();
    const res = await register({ ...alice, email: 'b@example.com', username: 'ALICE' });
    expect(res.statusCode).toBe(409);
    expect(res.json<ApiError>().fields).toEqual({ username: 'Username is already taken' });
  });

  it('lets only one of two racing sign-ups that differ in case through', async () => {
    for (let round = 0; round < 5; round++) {
      await resetDb(db);
      const results = await Promise.all([
        register({ ...alice, email: 'one@example.com', username: 'Bob' }),
        register({ ...alice, email: 'two@example.com', username: 'bob' }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(await db.user.count()).toBe(1);
    }
  });

  it('the database itself refuses a username that differs only in case', async () => {
    await register();
    await expect(
      db.user.create({ data: { email: 'x@example.com', username: 'ALICE', passwordHash: 'x' } }),
    ).rejects.toThrow();
  });

  it('validates input', async () => {
    const res = await register({ email: 'nope', username: 'a b', password: 'short' });
    expect(res.statusCode).toBe(400);
    expect(Object.keys(res.json<ApiError>().fields ?? {}).sort()).toEqual(['email', 'password', 'username']);
    expect(await db.user.count()).toBe(0);
  });
});

describe('password policy', () => {
  it.each([
    ['Short1!', 'at least 8 characters'],
    ['alllower-1', 'an uppercase letter'],
    ['ALLUPPER-1', 'a lowercase letter'],
    ['No-digits-here', 'a number'],
    ['NoSymbols123', 'a symbol'],
  ])('rejects %s (missing %s)', async (password, missing) => {
    const res = await register({ ...alice, password });
    expect(res.statusCode).toBe(400);
    const msg = res.json<ApiError>().fields?.password ?? '';
    expect(msg).toContain(missing);
    expect(msg.split(',')).toHaveLength(1); // only the failed rule is listed
  });

  it('lists every failed rule at once', async () => {
    const res = await register({ ...alice, password: 'abc' });
    expect(res.json<ApiError>().fields?.password).toBe(
      'Password needs: at least 8 characters, an uppercase letter, a number, a symbol (e.g. ! @ # $ %)',
    );
  });

  it('accepts non-ASCII letters and symbols', async () => {
    const res = await register({ ...alice, password: 'Пароль-2026' });
    expect(res.statusCode).toBe(201);
  });

  it('rejects passwords over 128 characters', async () => {
    const res = await register({ ...alice, password: `Aa1!${'x'.repeat(125)}` });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/auth/login', () => {
  beforeEach(async () => {
    await register();
  });

  it('signs in with email (any case) and password', async () => {
    const res = await login({ email: 'ALICE@example.com', password: alice.password });
    expect(res.statusCode).toBe(200);
    expect(res.json<AuthResponse>().user.username).toBe('alice');
    const cookie = sidOf(res);
    expect(cookie.expires).toBeUndefined();

    const session = await db.session.findUniqueOrThrow({
      where: { tokenHash: hashToken(cookie.value) },
    });
    expect(session.persistent).toBe(false);
  });

  it('sets a persistent cookie with "keep me signed in"', async () => {
    const res = await login({ email: alice.email, password: alice.password, keepSignedIn: true });
    const cookie = sidOf(res);
    expect(cookie.expires).toBeInstanceOf(Date);
    expect(cookie.expires!.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
  });

  it('rejects a wrong password and an unknown email the same way', async () => {
    const wrong = await login({ email: alice.email, password: 'wrong password' });
    const unknown = await login({ email: 'nobody@example.com', password: 'whatever1' });
    for (const res of [wrong, unknown]) {
      expect(res.statusCode).toBe(401);
      expect(res.json<ApiError>()).toEqual({ error: 'Invalid email or password' });
      expect(res.cookies).toHaveLength(0);
    }
  });
});

describe('POST /api/auth/logout', () => {
  it('ends only the current session', async () => {
    await register();
    const a = sidOf(await login({ email: alice.email, password: alice.password })).value;
    const b = sidOf(await login({ email: alice.email, password: alice.password })).value;

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { [SESSION_COOKIE]: a },
    });
    expect(res.statusCode).toBe(204);
    expect(sidOf(res).value).toBe(''); // cookie cleared

    expect((await me(a)).statusCode).toBe(401);
    expect((await me(b)).statusCode).toBe(200);
  });

  it('is a no-op when not signed in', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(res.statusCode).toBe(204);
  });
});

describe('GET /api/auth/me', () => {
  it('returns 401 without or with an unknown/expired session', async () => {
    expect((await me()).statusCode).toBe(401);
    expect((await me('bogus')).statusCode).toBe(401);

    const sid = sidOf(await register()).value;
    await db.session.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await me(sid)).statusCode).toBe(401);
  });
});
