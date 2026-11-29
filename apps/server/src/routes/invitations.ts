import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { InvitationListResponse, RoomResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { addMember } from '../chat/membership.js';
import { HttpError } from '../http.js';
import { invitationsChanged } from '../realtime/io.js';

type InvitationParams = { Params: { id: string } };

function idParam(req: FastifyRequest<InvitationParams>): number {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'Invitation not found');
  return id;
}

/** The invitee's side of room invitations (§2.4.4, §2.4.9). */
export async function invitationRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  app.get('/api/invitations', { preHandler: requireAuth }, async (req): Promise<InvitationListResponse> => {
    const rows = await db.roomInvitation.findMany({
      where: { inviteeId: req.auth!.user.id },
      select: {
        id: true,
        createdAt: true,
        chat: { select: { id: true, name: true, description: true } },
        inviter: { select: { id: true, username: true } },
      },
      orderBy: { id: 'desc' },
    });
    return {
      invitations: rows.map((r) => ({
        id: r.id,
        room: { id: r.chat.id, name: r.chat.name!, description: r.chat.description },
        inviter: r.inviter,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  });

  app.post<InvitationParams>(
    '/api/invitations/:id/accept',
    { preHandler: requireAuth },
    async (req): Promise<RoomResponse> => {
      const userId = req.auth!.user.id;
      const invitation = await db.roomInvitation.findFirst({
        where: { id: idParam(req), inviteeId: userId },
        select: { id: true, chatId: true },
      });
      if (!invitation) throw new HttpError(404, 'Invitation not found');
      const room = await addMember(app, invitation.chatId, userId);
      if (!room) {
        // Banned after being invited: the invitation is void.
        await db.roomInvitation.deleteMany({ where: { id: invitation.id } });
        invitationsChanged(app.io, userId);
        throw new HttpError(403, 'You are banned from this room');
      }
      invitationsChanged(app.io, userId);
      return room;
    },
  );

  app.post<InvitationParams>(
    '/api/invitations/:id/decline',
    { preHandler: requireAuth },
    async (req, reply) => {
      const userId = req.auth!.user.id;
      const { count } = await db.roomInvitation.deleteMany({
        where: { id: idParam(req), inviteeId: userId },
      });
      if (count === 0) throw new HttpError(404, 'Invitation not found');
      invitationsChanged(app.io, userId);
      return reply.code(204).send();
    },
  );
}
