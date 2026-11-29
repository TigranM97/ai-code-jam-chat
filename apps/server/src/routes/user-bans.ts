import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { UserBansResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { friendPair } from '../chat/friends.js';
import { HttpError } from '../http.js';
import { unlinkFriends } from '../realtime/io.js';

type UserParams = { Params: { userId: string } };

function userIdParam(req: FastifyRequest<UserParams>): number {
  const id = Number(req.params.userId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'User not found');
  return id;
}

/** User-to-user bans (§2.3.5). Bans are directional; either direction blocks contact. */
export async function userBanRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get('/api/user-bans', { preHandler: requireAuth }, async (req): Promise<UserBansResponse> => {
    const rows = await db.userBan.findMany({
      where: { blockerId: req.auth!.user.id },
      select: { createdAt: true, blocked: { select: { id: true, username: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return { bans: rows.map((r) => ({ user: r.blocked, createdAt: r.createdAt.toISOString() })) };
  });

  app.put<UserParams>('/api/user-bans/:userId', { preHandler: requireAuth }, async (req, reply) => {
    const me = req.auth!.user.id;
    const other = userIdParam(req);
    if (other === me) throw new HttpError(400, "You can't ban yourself");
    const exists = await db.user.findUnique({ where: { id: other }, select: { id: true } });
    if (!exists) throw new HttpError(404, 'User not found');
    await db.$transaction([
      db.userBan.createMany({ data: [{ blockerId: me, blockedId: other }], skipDuplicates: true }),
      db.friendship.deleteMany({ where: friendPair(me, other) }),
      db.friendRequest.deleteMany({
        where: {
          OR: [
            { fromId: me, toId: other },
            { fromId: other, toId: me },
          ],
        },
      }),
    ]);
    // Stops presence following and tells both sides to refresh friends and chats (the DM freezes).
    unlinkFriends(app.io, me, other);
    return reply.code(204).send();
  });

  app.delete<UserParams>('/api/user-bans/:userId', { preHandler: requireAuth }, async (req, reply) => {
    const me = req.auth!.user.id;
    const other = userIdParam(req);
    const { count } = await db.userBan.deleteMany({ where: { blockerId: me, blockedId: other } });
    if (count === 0) throw new HttpError(404, 'Ban not found');
    unlinkFriends(app.io, me, other);
    return reply.code(204).send();
  });
}
