import type { FastifyInstance } from 'fastify';
import { Prisma } from '../generated/prisma/client.js';
import {
  chatChanged,
  endSessionSockets,
  friendsChanged,
  invitationsChanged,
  membersChanged,
  rooms,
  userSignedOut,
} from '../realtime/io.js';
import { deleteRoom } from './membership.js';

/** Rooms created while the account is being deleted (by an in-flight request) are retried. */
const MAX_ATTEMPTS = 5;

/**
 * Deletes an account (§2.1.5). Every session ends first, so the user can't start anything new;
 * then the rooms they own are deleted with their messages and files (`deleteRoom`), and the user
 * row goes, which removes their memberships, bans, invitations, friendships, friend requests and
 * user bans (cascade). Their messages in other rooms stay as "Deleted user"; DMs stay readable
 * (frozen) for the other participant. Everyone affected is told live.
 */
export async function deleteAccount(app: FastifyInstance, userId: number): Promise<void> {
  const { db, io } = app;

  const sessions = await db.session.findMany({ where: { userId }, select: { id: true } });
  await db.session.deleteMany({ where: { userId } });
  for (const s of sessions) endSessionSockets(io, s.id);
  userSignedOut(io, userId);

  for (let attempt = 1; ; attempt++) {
    const owned = await db.chat.findMany({ where: { ownerId: userId }, select: { id: true } });
    for (const room of owned) await deleteRoom(app, room.id);

    try {
      const affected = await db.$transaction(async (tx) => {
        const [memberships, bans, invitations, friendships, requests, userBans] = await Promise.all([
          tx.chatMember.findMany({
            where: { userId },
            select: { chatId: true, chat: { select: { type: true } } },
          }),
          tx.roomBan.findMany({
            where: { OR: [{ userId }, { bannedById: userId }] },
            select: { chatId: true },
          }),
          tx.roomInvitation.findMany({ where: { inviterId: userId }, select: { inviteeId: true } }),
          tx.friendship.findMany({
            where: { OR: [{ userLowId: userId }, { userHighId: userId }] },
            select: { userLowId: true, userHighId: true },
          }),
          tx.friendRequest.findMany({
            where: { OR: [{ fromId: userId }, { toId: userId }] },
            select: { fromId: true, toId: true },
          }),
          tx.userBan.findMany({
            where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
            select: { blockerId: true, blockedId: true },
          }),
        ]);
        await tx.user.delete({ where: { id: userId } });
        const others = (pairs: [number, number][]) => pairs.flat().filter((id) => id !== userId);
        return {
          rooms: memberships.filter((m) => m.chat.type === 'room').map((m) => m.chatId),
          dms: memberships.filter((m) => m.chat.type === 'dm').map((m) => m.chatId),
          bannedIn: bans.map((b) => b.chatId),
          invitees: invitations.map((i) => i.inviteeId),
          contacts: others([
            ...friendships.map((f): [number, number] => [f.userLowId, f.userHighId]),
            ...requests.map((r): [number, number] => [r.fromId, r.toId]),
            ...userBans.map((b): [number, number] => [b.blockerId, b.blockedId]),
          ]),
        };
      });

      // Member lists and ban lists of the rooms they were in or had bans in.
      for (const chatId of new Set([...affected.rooms, ...affected.bannedIn])) membersChanged(io, chatId);
      // The DM peer's chat list: the dialog is now frozen ("deleted").
      for (const chatId of affected.dms) chatChanged(io, chatId);
      // Invitations they sent stay (inviter shown as deleted); the invitees' lists refresh.
      for (const id of new Set(affected.invitees)) invitationsChanged(io, id);
      const contacts = [...new Set(affected.contacts)];
      if (contacts.length) {
        friendsChanged(io, ...contacts);
        io.to(contacts.map(rooms.user)).emit('chats:changed');
        io.in(rooms.presence(userId)).socketsLeave(rooms.presence(userId));
      }
      return;
    } catch (err) {
      // A room they created after the list above was read (owner FK is RESTRICT): go again.
      const ownerRace = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003';
      if (!ownerRace || attempt >= MAX_ATTEMPTS) throw err;
    }
  }
}
