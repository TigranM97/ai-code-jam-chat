import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ChangePasswordResponse } from '@chat/shared';
import { SESSION_COOKIE } from '../src/auth/sessions.js';
import { INVALID_RESET_LINK } from '../src/routes/password.js';
import {
  CaptureMailer,
  connectSocket,
  createTestApp,
  createTestDb,
  listen,
  resetDb,
  signUp,
  type ClientSocket,
} from './helpers.js';

const db = createTestDb();
const mailer = new CaptureMailer();
let app: FastifyInstance;
let url: string;
const sockets: ClientSocket[] = [];

const OLD = 'Password-123';
const NEW = 'Brand-new-pass-9';

beforeAll(async () => {
  app = await createTestApp(db, { mailer });
  url = await listen(app);
});
beforeEach(async () => {
  await resetDb(db);
  mailer.sent.length = 0;
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.disconnect();
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const email = (username: string) => `${username}@example.com`;

const login = (username: string, password: string) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: email(username), password } });

async function sid(username: string, password = OLD): Promise<string> {
  const res = await login(username, password);
  const value = res.cookies.find((c) => c.name === SESSION_COOKIE)?.value;
  if (!value) throw new Error(`login failed: ${res.statusCode}`);
  return value;
}

const me = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: cookie } });

const change = (cookie: string | null, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/password',
    cookies: cookie ? { [SESSION_COOKIE]: cookie } : {},
    payload: payload as object,
  });

const requestReset = (address: string) =>
  app.inject({ method: 'POST', url: '/api/auth/password-reset/request', payload: { email: address } });

const reset = (token: string, password: string, cookie?: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/password-reset',
    cookies: cookie ? { [SESSION_COOKIE]: cookie } : {},
    payload: { token, password },
  });

/** Requests a reset link for `username` and returns the token from the emailed link. */
async function resetToken(username: string): Promise<string> {
  const from = mailer.sent.length;
  expect((await requestReset(email(username))).statusCode).toBe(204);
  const mail = await mailer.next(email(username), from);
  const token = /\/reset-password#token=([\w-]+)/.exec(mail.text)?.[1];
  if (!token) throw new Error('no link in email');
  return token;
}

function ended(socket: ClientSocket): Promise<void> {
  return new Promise((resolve) => socket.once('disconnect', () => resolve()));
}

describe('POST /api/auth/password (change)', () => {
  it('changes the password, keeps this session and signs out the others live', async () => {
    const here = await signUp(app, 'alice');
    const other = await sid('alice');
    await signUp(app, 'bob');
    const bob = await sid('bob');
    const otherSocket = await connectSocket(url, other);
    const hereSocket = await connectSocket(url, here);
    sockets.push(otherSocket, hereSocket);
    const otherGone = ended(otherSocket);

    const res = await change(here, { currentPassword: OLD, newPassword: NEW });
    expect(res.statusCode).toBe(200);
    expect(res.json<ChangePasswordResponse>()).toEqual({ signedOutSessions: 1 });
    await otherGone;

    expect((await me(here)).statusCode).toBe(200);
    expect(hereSocket.connected).toBe(true);
    expect((await me(other)).statusCode).toBe(401);
    expect((await me(bob)).statusCode).toBe(200); // other users are untouched
    expect((await login('alice', OLD)).statusCode).toBe(401);
    expect((await login('alice', NEW)).statusCode).toBe(200);
  });

  it('refuses a wrong current password and changes nothing', async () => {
    const here = await signUp(app, 'alice');
    const other = await sid('alice');
    const res = await change(here, { currentPassword: 'Wrong-pass-1', newPassword: NEW });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ fields: { currentPassword: 'Current password is incorrect' } });
    expect((await me(other)).statusCode).toBe(200);
    expect((await login('alice', OLD)).statusCode).toBe(200);
  });

  it('applies the password policy and refuses reusing the current password', async () => {
    const here = await signUp(app, 'alice');
    const weak = await change(here, { currentPassword: OLD, newPassword: 'short' });
    expect(weak.statusCode).toBe(400);
    expect(weak.json()).toMatchObject({ fields: { newPassword: expect.stringContaining('Password needs') } });
    const same = await change(here, { currentPassword: OLD, newPassword: OLD });
    expect(same.statusCode).toBe(400);
    expect(same.json()).toMatchObject({ fields: { newPassword: expect.stringContaining('different') } });
    expect((await login('alice', OLD)).statusCode).toBe(200);
  });

  it('needs a session', async () => {
    expect((await change(null, { currentPassword: OLD, newPassword: NEW })).statusCode).toBe(401);
  });

  it('voids a reset link sent before the change', async () => {
    const here = await signUp(app, 'alice');
    const token = await resetToken('alice');
    expect((await change(here, { currentPassword: OLD, newPassword: NEW })).statusCode).toBe(200);
    const res = await reset(token, 'Another-pass-7');
    expect(res.statusCode).toBe(400);
    expect((await login('alice', NEW)).statusCode).toBe(200);
  });
});

describe('password reset', () => {
  it('emails a single-use link that sets a new password and signs out every session', async () => {
    const first = await signUp(app, 'alice');
    const second = await sid('alice');
    const socket = await connectSocket(url, second);
    sockets.push(socket);
    const gone = ended(socket);

    const token = await resetToken('alice');
    const mail = mailer.sent.at(-1)!;
    expect(mail.subject).toMatch(/reset/i);
    expect(mail.text).toContain('alice');
    expect(mail.html).toContain(`#token=${token}`);
    // Only the hash is stored.
    const row = await db.passwordResetToken.findFirstOrThrow();
    expect(row.tokenHash).not.toContain(token);

    const res = await reset(token, NEW);
    expect(res.statusCode).toBe(204);
    await gone;
    expect((await me(first)).statusCode).toBe(401);
    expect((await me(second)).statusCode).toBe(401);
    expect((await login('alice', OLD)).statusCode).toBe(401);
    expect((await login('alice', NEW)).statusCode).toBe(200);

    // Used up.
    const again = await reset(token, 'Another-pass-7');
    expect(again.statusCode).toBe(400);
    expect(again.json()).toEqual({ error: INVALID_RESET_LINK });
    expect(await db.passwordResetToken.count()).toBe(0);
  });

  it('clears the cookie when the reset is done from a signed-in browser of that user', async () => {
    const here = await signUp(app, 'alice');
    const token = await resetToken('alice');
    const res = await reset(token, NEW, here);
    expect(res.statusCode).toBe(204);
    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie?.value).toBe('');
  });

  it('answers the same for unknown emails and sends nothing', async () => {
    await signUp(app, 'alice');
    const res = await requestReset('nobody@example.com');
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    await requestReset(email('alice')); // a known one, to know the async send has run
    await mailer.next(email('alice'), 0);
    expect(mailer.sent.map((m) => m.to)).toEqual([email('alice')]);
    expect(await db.passwordResetToken.count()).toBe(1);
  });

  it('matches the email case-insensitively and validates it', async () => {
    await signUp(app, 'alice');
    expect((await requestReset('ALICE@Example.com')).statusCode).toBe(204);
    await mailer.next(email('alice'), 0);
    expect((await requestReset('not-an-email')).statusCode).toBe(400);
  });

  it('sends one email per minute; a newer link replaces the older one', async () => {
    await signUp(app, 'alice');
    const firstToken = await resetToken('alice');
    // Within the cooldown: no second email, the first link still works.
    expect((await requestReset(email('alice'))).statusCode).toBe(204);
    await new Promise((r) => setTimeout(r, 200));
    expect(mailer.sent).toHaveLength(1);

    await db.passwordResetToken.updateMany({ data: { createdAt: new Date(Date.now() - 61_000) } });
    const secondToken = await resetToken('alice');
    expect(secondToken).not.toBe(firstToken);
    expect((await reset(firstToken, NEW)).statusCode).toBe(400);
    expect((await reset(secondToken, NEW)).statusCode).toBe(204);
  });

  it('refuses expired, made-up and malformed tokens, and weak passwords', async () => {
    await signUp(app, 'alice');
    const token = await resetToken('alice');

    const weak = await reset(token, 'weak');
    expect(weak.statusCode).toBe(400);
    expect(weak.json()).toMatchObject({ fields: { password: expect.stringContaining('Password needs') } });
    expect(await db.passwordResetToken.count()).toBe(1); // a refused password doesn't use the link

    expect((await reset('made-up-token', NEW)).statusCode).toBe(400);
    expect((await reset('', NEW)).statusCode).toBe(400);
    expect((await reset('x'.repeat(201), NEW)).statusCode).toBe(400);

    await db.passwordResetToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await reset(token, NEW);
    expect(expired.statusCode).toBe(400);
    expect(expired.json()).toEqual({ error: INVALID_RESET_LINK });
    expect((await login('alice', OLD)).statusCode).toBe(200);
  });

  it('lets only one of two concurrent uses of a link win', async () => {
    await signUp(app, 'alice');
    const token = await resetToken('alice');
    const results = await Promise.all([reset(token, 'First-pass-11'), reset(token, 'Second-pass-22')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 400]);
  });
});
