import { UNREAD_CAP, type UnreadEvent } from '@chat/shared';
import type { Db } from '../db.js';
import { Prisma } from '../generated/prisma/client.js';

// Unread state (§2.7) is `chat_members.last_read_message_id`: messages after it that are not
// deleted and not the member's own count as unread. Counting stops at UNREAD_CAP, so each chat
// costs at most UNREAD_CAP index entries on (chat_id, id).

export type UnreadState = Omit<UnreadEvent, 'chatId'>;

/** Unread state of the given chats for one member (chats they are not a member of are left out). */
export async function unreadStates(
  db: Db,
  userId: number,
  chatIds: number[],
): Promise<Map<number, UnreadState>> {
  if (chatIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ chat_id: number; last_read: bigint | null; unread: number }[]>`
    SELECT cm.chat_id, cm.last_read_message_id AS last_read,
      (SELECT count(*)::int FROM (
         SELECT 1 FROM messages m
         WHERE m.chat_id = cm.chat_id
           AND m.id > COALESCE(cm.last_read_message_id, 0)
           AND m.deleted_at IS NULL
           AND m.author_id IS DISTINCT FROM cm.user_id
         LIMIT ${UNREAD_CAP}
       ) newer) AS unread
    FROM chat_members cm
    WHERE cm.user_id = ${userId} AND cm.chat_id IN (${Prisma.join(chatIds)})`;
  return new Map(
    rows.map((r) => [
      r.chat_id,
      { unread: r.unread, lastReadMessageId: r.last_read === null ? null : Number(r.last_read) },
    ]),
  );
}

/**
 * Moves a member's read position forward to `messageId` (never back, never past the chat's
 * newest message). Returns the new unread state, or null if the user is not a member.
 */
export async function markRead(
  db: Db,
  userId: number,
  chatId: number,
  messageId: number,
): Promise<UnreadEvent | null> {
  await db.$executeRaw`
    UPDATE chat_members SET last_read_message_id = target.id
    FROM (
      SELECT LEAST(${BigInt(messageId)}::bigint,
                   (SELECT COALESCE(max(id), 0) FROM messages WHERE chat_id = ${chatId})) AS id
    ) target
    WHERE chat_id = ${chatId} AND user_id = ${userId}
      AND target.id > 0
      AND COALESCE(last_read_message_id, 0) < target.id`;
  const state = (await unreadStates(db, userId, [chatId])).get(chatId);
  return state ? { chatId, ...state } : null;
}

/** The chat's newest message id (null if it has none): where a new member starts reading. */
export async function newestMessageId(db: Db, chatId: number): Promise<bigint | null> {
  const m = await db.message.findFirst({
    where: { chatId },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  return m?.id ?? null;
}
