import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DmResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { chatSummary } from '../chat/access.js';
import { areFriends, friendPair, isBlockedEitherWay } from '../chat/friends.js';
import { isUniqueViolation } from '../db.js';
import { HttpError } from '../http.js';
import { joinChatChannel } from '../realtime/io.js';

type UserParams = { Params: { userId: string } };

function userIdParam(req: FastifyRequest<UserParams>): number {
  const id = Number(req.params.userId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'User not found');
  return id;
}

/** One dialog per pair of users: "<lower id>:<higher id>". */
const dmKey = (a: number, b: number) => {
  const { userLowId, userHighId } = friendPair(a, b);
  return `${userLowId}:${userHighId}`;
};

/**
 * Personal dialogs (§2.5.1): a chat of type `dm` with exactly two members and no admins. Messages,
 * history and presence go through the same chat endpoints and socket events as rooms; whether a
 * member may write is decided per message (`postBlocker`).
 */
export async function dmRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.post<UserParams>('/api/dms/:userId', { preHandler: requireAuth }, async (req): Promise<DmResponse> => {
    const me = req.auth!.user.id;
    const other = userIdParam(req);
    if (other === me) throw new HttpError(400, "You can't message yourself");
    const key = dmKey(me, other);

    const find = () => db.chat.findUnique({ where: { dmKey: key }, select: { id: true } });
    // An existing dialog is returned even when frozen: its history stays readable (§2.3.5).
    const existing = await find();
    if (existing) {
      const summary = await chatSummary(db, me, existing.id);
      if (summary) return summary;
    }

    const exists = await db.user.findUnique({ where: { id: other }, select: { id: true } });
    if (!exists) throw new HttpError(404, 'User not found');
    // §2.3.6: only friends with no ban either way may start a dialog.
    if ((await isBlockedEitherWay(db, me, other)) || !(await areFriends(db, me, other))) {
      throw new HttpError(403, 'You can only message your friends');
    }

    let chatId: number;
    try {
      const chat = await db.chat.create({
        data: {
          type: 'dm',
          dmKey: key,
          members: { create: [{ userId: me }, { userId: other }] },
        },
        select: { id: true },
      });
      chatId = chat.id;
    } catch (err) {
      // Both opened it at the same moment: use the one that won.
      if (!isUniqueViolation(err)) throw err;
      chatId = (await find())!.id;
    }
    // Both sides subscribe right away, so the first message reaches the other user live.
    joinChatChannel(app.io, me, chatId);
    joinChatChannel(app.io, other, chatId);
    const summary = await chatSummary(db, me, chatId);
    if (!summary) throw new HttpError(404, 'User not found');
    return summary;
  });
}
