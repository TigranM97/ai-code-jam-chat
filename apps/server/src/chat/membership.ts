import type { FastifyInstance } from 'fastify';
import type { ChatSummary } from '@chat/shared';
import type { Db } from '../db.js';
import { joinChatChannel, membersChanged } from '../realtime/io.js';
import { chatSummary } from './access.js';
import { ChatQueue } from './messages.js';
import { newestMessageId } from './unread.js';

/**
 * Serializes membership changes per room (join / accept vs. ban), so a join that passed the ban
 * check can't land after a ban that ran in between. Single server process, so in-memory is enough.
 */
export const membershipLock = new ChatQueue();

export async function isBanned(db: Db, chatId: number, userId: number): Promise<boolean> {
  const ban = await db.roomBan.findUnique({
    where: { chatId_userId: { chatId, userId } },
    select: { userId: true },
  });
  return ban !== null;
}

/**
 * Makes the user a member (idempotent) unless they are banned, drops any pending invitation to
 * that room, subscribes their open sockets and tells the room. Returns null if banned.
 */
export async function addMember(
  app: FastifyInstance,
  chatId: number,
  userId: number,
): Promise<ChatSummary | null> {
  const added = await membershipLock.run(chatId, async () => {
    if (await isBanned(app.db, chatId, userId)) return false;
    // A new member starts at the newest message: the room's old history isn't "unread".
    const lastReadMessageId = await newestMessageId(app.db, chatId);
    await app.db.$transaction([
      app.db.chatMember.createMany({ data: [{ chatId, userId, lastReadMessageId }], skipDuplicates: true }),
      app.db.roomInvitation.deleteMany({ where: { chatId, inviteeId: userId } }),
    ]);
    return true;
  });
  if (!added) return null;
  joinChatChannel(app.io, userId, chatId);
  membersChanged(app.io, chatId);
  return chatSummary(app.db, userId, chatId);
}
