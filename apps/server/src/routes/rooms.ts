import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CATALOG_PAGE_SIZE,
  createRoomSchema,
  inviteSchema,
  roomCatalogQuerySchema,
  updateRoomSchema,
  type RoomCatalogResponse,
  type RoomResponse,
} from '@chat/shared';
import { requireAuth } from '../auth/guard.js';
import { chatSummary, memberRole } from '../chat/access.js';
import { isUniqueViolation } from '../db.js';
import { isBlockedEitherWay } from '../chat/friends.js';
import { addMember, isBanned } from '../chat/membership.js';
import { HttpError, parseBody } from '../http.js';
import {
  chatChanged,
  invitationsChanged,
  joinChatChannel,
  leaveChatChannel,
  membersChanged,
} from '../realtime/io.js';

type RoomParams = { Params: { chatId: string } };

const NAME_TAKEN = () => new HttpError(409, 'Room name is taken', { name: 'Room name is taken' });

/** Escapes LIKE wildcards so a search for "50%" or "a_b" matches literally. */
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function chatIdParam(req: FastifyRequest<RoomParams>): number {
  const id = Number(req.params.chatId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'Room not found');
  return id;
}

export async function roomRoutes(app: FastifyInstance): Promise<void> {
  const { db } = app;

  // §2.4.1: any registered user may create a room; the creator becomes its owner.
  app.post('/api/rooms', { preHandler: requireAuth }, async (req, reply): Promise<RoomResponse> => {
    const body = parseBody(createRoomSchema, req);
    const userId = req.auth!.user.id;
    let chatId: number;
    try {
      const chat = await db.chat.create({
        data: {
          type: 'room',
          name: body.name,
          nameKey: body.name.toLowerCase(),
          description: body.description,
          visibility: body.visibility,
          ownerId: userId,
          members: { create: { userId, role: 'owner' } },
        },
        select: { id: true },
      });
      chatId = chat.id;
    } catch (err) {
      if (isUniqueViolation(err)) throw NAME_TAKEN();
      throw err;
    }
    joinChatChannel(app.io, userId, chatId);
    reply.code(201);
    return (await chatSummary(db, userId, chatId))!;
  });

  // Room settings: owner only (admins' powers in §2.4.7 don't include settings).
  app.patch<RoomParams>(
    '/api/rooms/:chatId',
    { preHandler: requireAuth },
    async (req): Promise<RoomResponse> => {
      const chatId = chatIdParam(req);
      const userId = req.auth!.user.id;
      const room = await chatSummary(db, userId, chatId);
      if (room?.type !== 'room') throw new HttpError(404, 'Room not found');
      if (room.role !== 'owner') throw new HttpError(403, 'Only the room owner can change its settings');
      const body = parseBody(updateRoomSchema, req);
      try {
        await db.chat.update({
          where: { id: chatId, type: 'room' },
          data: {
            ...(body.name !== undefined && { name: body.name, nameKey: body.name.toLowerCase() }),
            ...(body.description !== undefined && { description: body.description }),
            ...(body.visibility !== undefined && { visibility: body.visibility }),
          },
        });
      } catch (err) {
        if (isUniqueViolation(err)) throw NAME_TAKEN();
        throw err;
      }
      chatChanged(app.io, chatId);
      return (await chatSummary(db, userId, chatId))!;
    },
  );

  // §2.4.5: anyone may join a public room unless banned. Private rooms look like unknown ones.
  app.post<RoomParams>(
    '/api/rooms/:chatId/join',
    { preHandler: requireAuth },
    async (req): Promise<RoomResponse> => {
      const chatId = chatIdParam(req);
      const userId = req.auth!.user.id;
      const existing = await chatSummary(db, userId, chatId);
      if (existing?.type === 'room') return existing;
      const chat = await db.chat.findUnique({
        where: { id: chatId },
        select: { type: true, visibility: true },
      });
      if (chat?.type !== 'room' || chat.visibility !== 'public') {
        throw new HttpError(404, 'Room not found');
      }
      const room = await addMember(app, chatId, userId);
      if (!room) throw new HttpError(403, 'You are banned from this room');
      return room;
    },
  );

  // §2.4.5: members leave freely, except the owner (who may only delete the room).
  app.post<RoomParams>('/api/rooms/:chatId/leave', { preHandler: requireAuth }, async (req, reply) => {
    const chatId = chatIdParam(req);
    const userId = req.auth!.user.id;
    const room = await chatSummary(db, userId, chatId);
    // DMs have a fixed pair of members; nobody leaves them.
    if (room?.type !== 'room') throw new HttpError(404, 'Room not found');
    if (room.role === 'owner') {
      throw new HttpError(403, 'The owner cannot leave the room; delete it instead');
    }
    await db.chatMember.deleteMany({ where: { chatId, userId } });
    leaveChatChannel(app.io, userId, chatId);
    membersChanged(app.io, chatId);
    return reply.code(204).send();
  });

  // §2.4.9: any member of a private room may invite another user by username.
  app.post<RoomParams>('/api/rooms/:chatId/invitations', { preHandler: requireAuth }, async (req, reply) => {
    const chatId = chatIdParam(req);
    const userId = req.auth!.user.id;
    const room = await chatSummary(db, userId, chatId);
    if (room?.type !== 'room') throw new HttpError(404, 'Room not found');
    if (room.visibility !== 'private') {
      throw new HttpError(400, 'Public rooms are joined from the catalog; no invitation needed');
    }
    const { username } = parseBody(inviteSchema, req);
    const invitee = await db.user.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
      select: { id: true },
    });
    const fieldError = (status: number, msg: string) => new HttpError(status, msg, { username: msg });
    if (!invitee) throw fieldError(404, 'No user with that username');
    if (await memberRole(db, invitee.id, chatId)) throw fieldError(409, 'Already a member');
    // §2.3.5: a user ban (either way) blocks all personal contact, invitations included.
    if (await isBlockedEitherWay(db, userId, invitee.id)) {
      throw fieldError(403, "You can't invite this user");
    }
    if (await isBanned(db, chatId, invitee.id)) {
      throw fieldError(409, 'This user is banned from the room; unban them first');
    }
    await db.roomInvitation.createMany({
      data: [{ chatId, inviteeId: invitee.id, inviterId: userId }],
      skipDuplicates: true,
    });
    invitationsChanged(app.io, invitee.id);
    return reply.code(204).send();
  });

  // §2.4.3: catalog of public rooms with member counts and simple search.
  app.get('/api/rooms', { preHandler: requireAuth }, async (req): Promise<RoomCatalogResponse> => {
    const parsed = roomCatalogQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? 'Invalid query');
    const { q } = parsed.data;
    const userId = req.auth!.user.id;
    const pattern = likeEscape(q);
    const rows = await db.chat.findMany({
      where: {
        type: 'room',
        visibility: 'public',
        ...(q && {
          OR: [
            { name: { contains: pattern, mode: 'insensitive' } },
            { description: { contains: pattern, mode: 'insensitive' } },
          ],
        }),
      },
      select: {
        id: true,
        name: true,
        description: true,
        _count: { select: { members: true } },
        members: { where: { userId }, select: { userId: true } },
      },
      orderBy: [{ members: { _count: 'desc' } }, { nameKey: 'asc' }],
      take: CATALOG_PAGE_SIZE + 1,
    });
    return {
      rooms: rows.slice(0, CATALOG_PAGE_SIZE).map((r) => ({
        id: r.id,
        name: r.name!,
        description: r.description,
        memberCount: r._count.members,
        joined: r.members.length > 0,
      })),
      hasMore: rows.length > CATALOG_PAGE_SIZE,
    };
  });
}
