import type { FastifyInstance, FastifyRequest } from 'fastify';
import { banSchema, type MemberRole, type RoomBansResponse } from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { memberRole } from '../chat/access.js';
import { membershipLock } from '../chat/membership.js';
import type { Db } from '../db.js';
import { HttpError, parseBody } from '../http.js';
import {
  closeChatChannel,
  invitationsChanged,
  leaveChatChannel,
  membersChanged,
  userChatsChanged,
} from '../realtime/io.js';

// Room moderation (§2.4.6–2.4.8). Every rule is checked here, on the server:
// - admins (and the owner) ban/unban, see the ban list, grant admin, and remove admin from admins;
// - only the owner bans admins and deletes the room;
// - nobody bans the owner or takes the owner's admin rights.

type RoomParams = { Params: { chatId: string } };
type TargetParams = { Params: { chatId: string; userId: string } };

const positiveInt = (raw: string, notFound: string): number => {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, notFound);
  return n;
};

/** The actor's role; 404 for non-members (rooms they can't see), 403 if not one of `allowed`. */
async function requireRole(
  db: Db,
  req: FastifyRequest<RoomParams>,
  allowed: MemberRole[],
  forbidden: string,
): Promise<{ chatId: number; actorId: number; role: MemberRole }> {
  const chatId = positiveInt(req.params.chatId, 'Room not found');
  const actorId = req.auth!.user.id;
  const room = await db.chat.findUnique({ where: { id: chatId }, select: { type: true } });
  const role = room?.type === 'room' ? await memberRole(db, actorId, chatId) : null;
  if (role === null) throw new HttpError(404, 'Room not found');
  if (!allowed.includes(role)) throw new HttpError(403, forbidden);
  return { chatId, actorId, role };
}

const ADMINS: MemberRole[] = ['owner', 'admin'];

export async function moderationRoutes(app: FastifyInstance): Promise<void> {
  const { db, io } = app;

  app.get<RoomParams>(
    '/api/rooms/:chatId/bans',
    { preHandler: requireAuth },
    async (req): Promise<RoomBansResponse> => {
      const { chatId } = await requireRole(db, req, ADMINS, 'Only room admins can see the ban list');
      const rows = await db.roomBan.findMany({
        where: { chatId },
        select: {
          createdAt: true,
          user: { select: { id: true, username: true } },
          bannedBy: { select: { id: true, username: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      return {
        bans: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
      };
    },
  );

  // §2.4.8: removing a member is a ban; the user loses access at once and can't rejoin.
  app.post<RoomParams>('/api/rooms/:chatId/bans', { preHandler: requireAuth }, async (req, reply) => {
    const { chatId, actorId, role } = await requireRole(db, req, ADMINS, 'Only room admins can ban users');
    const { userId } = parseBody(banSchema, req);
    if (userId === actorId) throw new HttpError(400, 'You cannot ban yourself');
    const target = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!target) throw new HttpError(404, 'User not found');

    const { wasMember, hadInvitation } = await membershipLock.run(chatId, async () => {
      const targetRole = await memberRole(db, userId, chatId);
      if (targetRole === 'owner') throw new HttpError(403, 'The room owner cannot be banned');
      if (targetRole === 'admin' && role !== 'owner') {
        throw new HttpError(403, 'Only the owner can ban an admin');
      }
      const [members, invitations] = await db.$transaction([
        db.chatMember.deleteMany({ where: { chatId, userId } }),
        db.roomInvitation.deleteMany({ where: { chatId, inviteeId: userId } }),
        db.roomBan.upsert({
          where: { chatId_userId: { chatId, userId } },
          create: { chatId, userId, bannedById: actorId },
          update: {},
        }),
      ]);
      return { wasMember: members.count > 0, hadInvitation: invitations.count > 0 };
    });

    if (wasMember) leaveChatChannel(io, userId, chatId);
    // Always: other admins' ban lists follow too (a pre-emptive ban changes no membership).
    membersChanged(io, chatId);
    if (hadInvitation) invitationsChanged(io, userId);
    return reply.code(204).send();
  });

  app.delete<TargetParams>(
    '/api/rooms/:chatId/bans/:userId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { chatId } = await requireRole(db, req, ADMINS, 'Only room admins can unban users');
      const userId = positiveInt(req.params.userId, 'Ban not found');
      const { count } = await db.roomBan.deleteMany({ where: { chatId, userId } });
      if (count === 0) throw new HttpError(404, 'Ban not found');
      membersChanged(io, chatId); // admins' ban lists refresh
      return reply.code(204).send();
    },
  );

  app.put<TargetParams>(
    '/api/rooms/:chatId/admins/:userId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { chatId } = await requireRole(db, req, ADMINS, 'Only room admins can add admins');
      const userId = positiveInt(req.params.userId, 'Member not found');
      const targetRole = await memberRole(db, userId, chatId);
      if (targetRole === null) throw new HttpError(404, 'Member not found');
      if (targetRole === 'member') {
        await db.chatMember.updateMany({
          where: { chatId, userId, role: 'member' },
          data: { role: 'admin' },
        });
        membersChanged(io, chatId);
        userChatsChanged(io, userId);
      }
      return reply.code(204).send();
    },
  );

  app.delete<TargetParams>(
    '/api/rooms/:chatId/admins/:userId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { chatId } = await requireRole(db, req, ADMINS, 'Only room admins can remove admins');
      const userId = positiveInt(req.params.userId, 'Member not found');
      const targetRole = await memberRole(db, userId, chatId);
      if (targetRole === null) throw new HttpError(404, 'Member not found');
      if (targetRole === 'owner') throw new HttpError(403, 'The owner always keeps admin rights');
      if (targetRole === 'admin') {
        await db.chatMember.updateMany({
          where: { chatId, userId, role: 'admin' },
          data: { role: 'member' },
        });
        membersChanged(io, chatId);
        userChatsChanged(io, userId);
      }
      return reply.code(204).send();
    },
  );

  // §2.4.6: deleting a room deletes its messages (cascade). TODO(3.3): and its files on disk.
  app.delete<RoomParams>('/api/rooms/:chatId', { preHandler: requireAuth }, async (req, reply) => {
    const { chatId } = await requireRole(db, req, ['owner'], 'Only the owner can delete the room');
    const invitees = await db.roomInvitation.findMany({ where: { chatId }, select: { inviteeId: true } });
    await membershipLock.run(chatId, () => db.chat.delete({ where: { id: chatId } }));
    closeChatChannel(io, chatId);
    for (const { inviteeId } of invitees) invitationsChanged(io, inviteeId);
    return reply.code(204).send();
  });
}
