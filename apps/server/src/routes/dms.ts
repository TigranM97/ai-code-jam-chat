import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DmResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { chatSummary } from '../chat/access.js';
import { openDm } from '../chat/dms.js';
import { HttpError } from '../http.js';

type UserParams = { Params: { userId: string } };

function userIdParam(req: FastifyRequest<UserParams>): number {
  const id = Number(req.params.userId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'User not found');
  return id;
}

/**
 * Personal dialogs (§2.5.1): a chat of type `dm` with exactly two members and no admins. Messages,
 * history and presence go through the same chat endpoints and socket events as rooms; whether a
 * member may write is decided per message (`postBlocker`).
 */
export async function dmRoutes(app: FastifyInstance): Promise<void> {
  app.post<UserParams>('/api/dms/:userId', { preHandler: requireAuth }, async (req): Promise<DmResponse> => {
    const me = req.auth!.user.id;
    const res = await openDm(app, me, userIdParam(req));
    if (!res.ok) {
      if (res.reason === 'self') throw new HttpError(400, "You can't message yourself");
      if (res.reason === 'no_user') throw new HttpError(404, 'User not found');
      throw new HttpError(403, 'You can only message your friends');
    }
    const summary = await chatSummary(app.db, me, res.chatId);
    if (!summary) throw new HttpError(404, 'User not found');
    return summary;
  });
}
