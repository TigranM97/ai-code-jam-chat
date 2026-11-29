import type { FastifyInstance } from 'fastify';
import { revokeSessionsSchema, type RevokeSessionsResponse, type SessionsResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { clearSessionCookie } from '../auth/sessions.js';
import { parseBody } from '../http.js';
import { endSessionSockets, rooms } from '../realtime/io.js';

/** Active sessions screen (§2.2.4): list the user's sessions and sign out selected ones. */
export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get('/api/sessions', { preHandler: requireAuth }, async (req): Promise<SessionsResponse> => {
    const rows = await db.session.findMany({
      where: { userId: req.auth!.user.id, expiresAt: { gt: new Date() } },
      orderBy: [{ lastSeenAt: 'desc' }, { id: 'desc' }],
    });
    return {
      sessions: rows.map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        // IPv4 clients of a dual-stack socket show up as "::ffff:1.2.3.4".
        ip: s.ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '') ?? null,
        persistent: s.persistent,
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        current: s.id === req.auth!.id,
      })),
    };
  });

  // Ids of other users' sessions are ignored (no error), so ids can't be probed.
  app.post(
    '/api/sessions/revoke',
    { preHandler: requireAuth },
    async (req, reply): Promise<RevokeSessionsResponse> => {
      const { ids } = parseBody(revokeSessionsSchema, req);
      const auth = req.auth!;
      const targets = await db.session.findMany({
        where: { userId: auth.user.id, id: { in: ids } },
        select: { id: true },
      });
      const targetIds = targets.map((t) => t.id);
      const { count } = await db.session.deleteMany({
        where: { userId: auth.user.id, id: { in: targetIds } },
      });
      // Every following request/handshake with those cookies is refused; open sockets go now.
      for (const id of targetIds) endSessionSockets(app.io, id);
      const signedOut = targetIds.includes(auth.id);
      if (signedOut) clearSessionCookie(reply);
      if (count) sessionsChanged(app, auth.user.id);
      return { revoked: count, signedOut };
    },
  );
}

/** Tells the user's open tabs to refresh their sessions list. */
export function sessionsChanged(app: FastifyInstance, userId: number): void {
  app.io.to(rooms.user(userId)).emit('sessions:changed');
}
