import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CurrentUser } from '@chat/shared';
import type { Db } from '../db.js';

export const SESSION_COOKIE = 'sid';
/** Server-side lifetime of a session (both kinds); persistent cookies get the same max-age. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** How often (at most) a used session gets its last_seen_at / expires_at pushed forward. */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

export interface SessionInfo {
  id: number;
  persistent: boolean;
  user: CurrentUser;
}

function setSessionCookie(reply: FastifyReply, token: string, persistent: boolean, expiresAt: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    // No expiry → browser-session cookie, dropped when the browser closes.
    ...(persistent ? { expires: expiresAt } : {}),
  });
}

/** Creates a session row and sets the cookie. Only the token's hash is stored. */
export async function startSession(
  db: Db,
  req: FastifyRequest,
  reply: FastifyReply,
  userId: number,
  persistent: boolean,
): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.session.create({
    data: {
      tokenHash: hashToken(token),
      userId,
      persistent,
      userAgent: req.headers['user-agent']?.slice(0, 512) ?? null,
      ip: req.ip,
      expiresAt,
    },
  });
  setSessionCookie(reply, token, persistent, expiresAt);
}

/**
 * Resolves a raw cookie token to a live session, or null. Sliding expiry: a session used more
 * than SESSION_TOUCH_INTERVAL_MS after its last touch gets last_seen_at = now and a fresh TTL;
 * with `reply`, a persistent session's cookie is re-issued with the new expiry.
 */
export async function authenticate(
  db: Db,
  token: string | undefined,
  reply?: FastifyReply,
): Promise<SessionInfo | null> {
  if (!token) return null;
  const session = await db.session.findUnique({
    where: { tokenHash: hashToken(token) },
    select: {
      id: true,
      persistent: true,
      expiresAt: true,
      lastSeenAt: true,
      user: { select: { id: true, email: true, username: true } },
    },
  });
  const now = Date.now();
  if (!session || session.expiresAt.getTime() <= now) return null;

  if (now - session.lastSeenAt.getTime() > SESSION_TOUCH_INTERVAL_MS) {
    const expiresAt = new Date(now + SESSION_TTL_MS);
    // updateMany: no error if the session was deleted concurrently (e.g. logged out elsewhere).
    await db.session.updateMany({
      where: { id: session.id },
      data: { lastSeenAt: new Date(now), expiresAt },
    });
    if (reply && session.persistent) setSessionCookie(reply, token, true, expiresAt);
  }
  return { id: session.id, persistent: session.persistent, user: session.user };
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}
