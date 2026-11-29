import { GENERAL_ROOM, type ChatSummary, type DmFrozenReason, type DmInfo } from '@chat/shared';
import type { Db } from '../db.js';
import { newestMessageId, unreadStates } from './unread.js';

// The one place that decides who can see a chat: membership in `chat_members`. Room bans and
// removals delete the membership row; DMs stay readable when frozen (ban or ended friendship),
// and `postBlocker` decides whether a member may write.

/** The `general` room's id; recreates the row if it is missing (e.g. after a test truncate). */
export async function generalChatId(db: Db): Promise<number> {
  const where = { nameKey: GENERAL_ROOM };
  const found = await db.chat.findUnique({ where, select: { id: true } });
  if (found) return found.id;
  // ON CONFLICT DO NOTHING: safe when several connections recreate it at once (upsert isn't).
  await db.chat.createMany({
    data: [{ type: 'room', name: GENERAL_ROOM, nameKey: GENERAL_ROOM, visibility: 'public' }],
    skipDuplicates: true,
  });
  return (await db.chat.findUniqueOrThrow({ where, select: { id: true } })).id;
}

/** Every new user starts as a member of `general` (its old history doesn't count as unread). */
export async function joinGeneral(db: Db, userId: number): Promise<void> {
  const chatId = await generalChatId(db);
  const lastReadMessageId = await newestMessageId(db, chatId);
  await db.chatMember.createMany({ data: [{ chatId, userId, lastReadMessageId }], skipDuplicates: true });
}

const summarySelect = {
  role: true,
  chat: { select: { id: true, type: true, name: true, description: true, visibility: true } },
} as const;

type SummaryRow = {
  role: ChatSummary['role'];
  chat: Omit<ChatSummary, 'role' | 'dm' | 'unread' | 'lastReadMessageId'>;
};

/** Adds DM info (peer, freeze) to the rows that are DMs, and every chat's unread state. */
async function toSummaries(db: Db, userId: number, rows: SummaryRow[]): Promise<ChatSummary[]> {
  const [dms, unread] = await Promise.all([
    dmInfos(
      db,
      userId,
      rows.filter((r) => r.chat.type === 'dm').map((r) => r.chat.id),
    ),
    unreadStates(
      db,
      userId,
      rows.map((r) => r.chat.id),
    ),
  ]);
  return rows.map(({ role, chat }) => ({
    ...chat,
    role,
    dm: dms.get(chat.id) ?? null,
    ...(unread.get(chat.id) ?? { unread: 0, lastReadMessageId: null }),
  }));
}

/**
 * The other participant of each DM and whether `userId` may still write there (§2.3.6: only
 * friends with no user ban either way). Computed on read, so a friendship or ban change applies
 * at once without touching the DM itself.
 */
async function dmInfos(db: Db, userId: number, chatIds: number[]): Promise<Map<number, DmInfo>> {
  if (chatIds.length === 0) return new Map();
  const peers = await db.chatMember.findMany({
    where: { chatId: { in: chatIds }, userId: { not: userId } },
    select: { chatId: true, user: { select: { id: true, username: true } } },
  });
  const peerIds = peers.map((p) => p.user.id);
  const [friendships, bans] = await Promise.all([
    db.friendship.findMany({
      where: {
        OR: [
          { userLowId: userId, userHighId: { in: peerIds } },
          { userHighId: userId, userLowId: { in: peerIds } },
        ],
      },
      select: { userLowId: true, userHighId: true },
    }),
    db.userBan.findMany({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: peerIds } },
          { blockedId: userId, blockerId: { in: peerIds } },
        ],
      },
      select: { blockerId: true, blockedId: true },
    }),
  ]);
  const friends = new Set(friendships.map((f) => (f.userLowId === userId ? f.userHighId : f.userLowId)));
  const iBanned = new Set(bans.filter((b) => b.blockerId === userId).map((b) => b.blockedId));
  const bannedMe = new Set(bans.filter((b) => b.blockedId === userId).map((b) => b.blockerId));
  const peerOf = new Map(peers.map((p) => [p.chatId, p.user]));

  return new Map(
    chatIds.map((chatId): [number, DmInfo] => {
      const peer = peerOf.get(chatId) ?? null;
      const frozen: DmFrozenReason | null = !peer
        ? 'deleted'
        : iBanned.has(peer.id)
          ? 'you_banned'
          : bannedMe.has(peer.id)
            ? 'banned_you'
            : friends.has(peer.id)
              ? null
              : 'not_friends';
      return [chatId, { peer, frozen }];
    }),
  );
}

/** Chats the user is a member of, with their role in each. */
export async function accessibleChats(db: Db, userId: number): Promise<ChatSummary[]> {
  const rows = await db.chatMember.findMany({
    where: { userId },
    select: summarySelect,
    orderBy: { chatId: 'asc' },
  });
  return toSummaries(db, userId, rows);
}

/** One chat as the given member sees it; null if they are not a member. */
export async function chatSummary(db: Db, userId: number, chatId: number): Promise<ChatSummary | null> {
  const row = await db.chatMember.findUnique({
    where: { chatId_userId: { chatId, userId } },
    select: summarySelect,
  });
  return row && (await toSummaries(db, userId, [row]))[0]!;
}

/**
 * Why `userId` can't post in `chatId` right now: `not_found` (not a member) or a DM freeze
 * reason; null if they can.
 */
export async function postBlocker(
  db: Db,
  userId: number,
  chatId: number,
): Promise<'not_found' | DmFrozenReason | null> {
  const member = await db.chatMember.findUnique({
    where: { chatId_userId: { chatId, userId } },
    select: { chat: { select: { type: true } } },
  });
  if (!member) return 'not_found';
  if (member.chat.type !== 'dm') return null;
  return (await dmInfos(db, userId, [chatId])).get(chatId)!.frozen;
}

/** The user's role in a chat, or null if they are not a member. */
export async function memberRole(
  db: Db,
  userId: number,
  chatId: number,
): Promise<ChatSummary['role'] | null> {
  const member = await db.chatMember.findUnique({
    where: { chatId_userId: { chatId, userId } },
    select: { role: true },
  });
  return member?.role ?? null;
}

export async function canAccessChat(db: Db, userId: number, chatId: number): Promise<boolean> {
  return (await memberRole(db, userId, chatId)) !== null;
}

/** Members of a chat with their roles, by username. */
export async function chatMembers(
  db: Db,
  chatId: number,
): Promise<{ id: number; username: string; role: ChatSummary['role'] }[]> {
  const rows = await db.chatMember.findMany({
    where: { chatId },
    select: { role: true, user: { select: { id: true, username: true } } },
    orderBy: { user: { username: 'asc' } },
  });
  return rows.map((r) => ({ ...r.user, role: r.role }));
}
