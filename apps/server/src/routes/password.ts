import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  changePasswordSchema,
  PASSWORD_RESET_TTL_MINUTES,
  passwordResetRequestSchema,
  passwordResetSchema,
  type ChangePasswordResponse,
} from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { clearSessionCookie, hashToken } from '../auth/sessions.js';
import type { Db } from '../db.js';
import { HttpError, parseBody } from '../http.js';
import { appUrl } from '../mail/mailer.js';
import { endSessionSockets, userSignedOut } from '../realtime/io.js';
import { sessionsChanged } from './sessions.js';

/** A user asking again within this window gets no second email (the first link still works). */
export const RESET_REQUEST_COOLDOWN_MS = 60 * 1000;

export const INVALID_RESET_LINK = 'This reset link is invalid or has expired. Request a new one.';

type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0];

/** Deletes the user's sessions (all, or all but `keepId`); returns the deleted ids. */
async function deleteSessions(tx: Tx, userId: number, keepId?: number): Promise<number[]> {
  const rows = await tx.$queryRaw<{ id: number }[]>`
    DELETE FROM sessions WHERE user_id = ${userId} AND id <> ${keepId ?? -1} RETURNING id`;
  return rows.map((r) => r.id);
}

/** Password change for signed-in users and reset by emailed link (§2.1.4). */
export async function passwordRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  /**
   * Signs the ended sessions' tabs out and refreshes the user's sessions lists; XMPP connections
   * (signed in with the old password) end too.
   */
  function endSessions(userId: number, ids: number[]) {
    for (const id of ids) endSessionSockets(app.io, id);
    if (ids.length) sessionsChanged(app, userId);
    userSignedOut(app.io, userId);
  }

  // Keeps the current session; every other session of the user is signed out.
  app.post(
    '/api/auth/password',
    { preHandler: requireAuth },
    async (req): Promise<ChangePasswordResponse> => {
      const body = parseBody(changePasswordSchema, req);
      const auth = req.auth!;
      const user = await db.user.findUniqueOrThrow({
        where: { id: auth.user.id },
        select: { passwordHash: true },
      });
      if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
        throw new HttpError(400, 'Current password is incorrect', {
          currentPassword: 'Current password is incorrect',
        });
      }
      if (await verifyPassword(body.newPassword, user.passwordHash)) {
        throw new HttpError(400, 'Choose a password different from the current one', {
          newPassword: 'Choose a password different from the current one',
        });
      }
      const passwordHash = await hashPassword(body.newPassword);
      const ended = await db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: auth.user.id }, data: { passwordHash } });
        // A reset link sent before the change must not undo it.
        await tx.passwordResetToken.deleteMany({ where: { userId: auth.user.id } });
        return deleteSessions(tx, auth.user.id, auth.id);
      });
      endSessions(auth.user.id, ended);
      return { signedOutSessions: ended.length };
    },
  );

  // Always 204, and the email goes out after the response, so neither the status nor the
  // timing tells whether the address is registered.
  app.post('/api/auth/password-reset/request', async (req, reply) => {
    const { email } = parseBody(passwordResetRequestSchema, req);
    void sendResetLink(email).catch((err: unknown) => {
      req.log.error({ err }, 'password reset email failed');
    });
    return reply.code(204).send();
  });

  async function sendResetLink(email: string): Promise<void> {
    const user = await db.user.findUnique({ where: { email }, select: { id: true, username: true } });
    if (!user) return;
    const recent = await db.passwordResetToken.findFirst({
      where: { userId: user.id, createdAt: { gt: new Date(Date.now() - RESET_REQUEST_COOLDOWN_MS) } },
      select: { id: true },
    });
    if (recent) return;

    const token = randomBytes(32).toString('base64url');
    await db.$transaction([
      // Only the newest link works.
      db.passwordResetToken.deleteMany({ where: { userId: user.id } }),
      db.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000),
        },
      }),
    ]);
    // In the fragment, so the token never reaches server logs or Referer headers.
    const link = `${appUrl()}/reset-password#token=${token}`;
    await app.mailer.send({
      to: email,
      subject: 'Reset your Chat password',
      text: [
        `Hi ${user.username},`,
        '',
        'Someone (hopefully you) asked to reset the password of your Chat account.',
        `Open this link to choose a new password (it works once, for ${PASSWORD_RESET_TTL_MINUTES} minutes):`,
        '',
        link,
        '',
        'If you did not ask for this, ignore this email; your password stays the same.',
      ].join('\n'),
      html: [
        `<p>Hi ${escapeHtml(user.username)},</p>`,
        '<p>Someone (hopefully you) asked to reset the password of your Chat account.</p>',
        `<p><a href="${escapeHtml(link)}">Choose a new password</a> (the link works once, for ${PASSWORD_RESET_TTL_MINUTES} minutes).</p>`,
        '<p>If you did not ask for this, ignore this email; your password stays the same.</p>',
      ].join('\n'),
    });
  }

  // Single use; signs out every session of the user (whoever had the old password is out).
  app.post('/api/auth/password-reset', async (req, reply) => {
    const { token, password } = parseBody(passwordResetSchema, req);
    const passwordHash = await hashPassword(password);
    const result = await db.$transaction(async (tx) => {
      // Deleting first makes the token single-use even under concurrent requests.
      const rows = await tx.$queryRaw<{ user_id: number }[]>`
        DELETE FROM password_reset_tokens
        WHERE token_hash = ${hashToken(token)} AND expires_at > ${new Date()}
        RETURNING user_id`;
      const userId = rows[0]?.user_id;
      if (userId === undefined) return null;
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      await tx.passwordResetToken.deleteMany({ where: { userId } });
      return { userId, ended: await deleteSessions(tx, userId) };
    });
    if (!result) throw new HttpError(400, INVALID_RESET_LINK);
    endSessions(result.userId, result.ended);
    if (req.auth?.user.id === result.userId) clearSessionCookie(reply);
    return reply.code(204).send();
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
