import {
  DM_FROZEN_TEXT,
  isImageType,
  replyPreviewText,
  type Ack,
  type HistoryResponse,
  type MessageDto,
} from '@chat/shared';
import type { Db } from '../db.js';
import { memberRole, postBlocker } from './access.js';

const authorSelect = { select: { id: true, username: true } } as const;

export const messageSelect = {
  id: true,
  chatId: true,
  text: true,
  createdAt: true,
  editedAt: true,
  author: authorSelect,
  replyTo: {
    select: {
      id: true,
      text: true,
      deletedAt: true,
      author: authorSelect,
      attachment: { select: { name: true } },
    },
  },
  attachment: { select: { id: true, name: true, mimeType: true, size: true } },
} as const;

type Author = { id: number; username: string } | null;

interface MessageRow {
  id: bigint;
  chatId: number;
  text: string;
  createdAt: Date;
  editedAt: Date | null;
  author: Author;
  replyTo: {
    id: bigint;
    text: string;
    deletedAt: Date | null;
    author: Author;
    attachment: { name: string } | null;
  } | null;
  attachment: { id: number; name: string; mimeType: string; size: number } | null;
}

export function toMessageDto(m: MessageRow): MessageDto {
  const r = m.replyTo;
  const a = m.attachment;
  return {
    id: Number(m.id),
    chatId: m.chatId,
    author: m.author,
    text: m.text,
    replyTo: r && {
      id: Number(r.id),
      author: r.author,
      text: r.deletedAt ? '' : replyPreviewText(r.text, r.attachment?.name),
      deleted: r.deletedAt !== null,
    },
    attachment: a && { ...a, isImage: isImageType(a.mimeType) },
    createdAt: m.createdAt.toISOString(),
    editedAt: m.editedAt?.toISOString() ?? null,
  };
}

/**
 * Server-side send queue: work for one chat runs strictly one after another, so messages are
 * stored and fanned out in the same order (ids and broadcast order agree). Different chats
 * proceed in parallel.
 */
export class ChatQueue {
  private readonly tails = new Map<number, Promise<unknown>>();

  run<T>(chatId: number, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(chatId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.catch(() => undefined);
    this.tails.set(chatId, tail);
    void tail.then(() => {
      if (this.tails.get(chatId) === tail) this.tails.delete(chatId);
    });
    return next;
  }
}

const NOT_FOUND = { ok: false, error: 'Message not found' } as const;

/** A file already written to the store, to be attached to a new message. */
export interface NewAttachment {
  name: string;
  mimeType: string;
  size: number;
  storageKey: string;
}

/**
 * Stores a new message after checking the author may post there and the replied-to message.
 * With an attachment, the text is its optional comment and may be empty.
 */
export async function createMessage(
  db: Db,
  input: {
    chatId: number;
    authorId: number;
    text: string;
    replyToId?: number | undefined;
    attachment?: NewAttachment;
  },
): Promise<Ack<MessageDto>> {
  const blocker = await postBlocker(db, input.authorId, input.chatId);
  if (blocker === 'not_found') return { ok: false, error: 'Chat not found' };
  if (blocker) return { ok: false, error: DM_FROZEN_TEXT[blocker] };
  const replyToId = input.replyToId === undefined ? null : BigInt(input.replyToId);
  if (replyToId !== null) {
    const target = await db.message.findFirst({
      where: { id: replyToId, chatId: input.chatId, deletedAt: null },
      select: { id: true },
    });
    if (!target) return { ok: false, error: 'The message you are replying to is gone' };
  }
  const row = await db.message.create({
    data: {
      chatId: input.chatId,
      authorId: input.authorId,
      text: input.text,
      replyToId,
      ...(input.attachment && { attachment: { create: input.attachment } }),
    },
    select: messageSelect,
  });
  // Writing in a chat means you have read it: the author's read position moves to their message.
  await db.chatMember.updateMany({
    where: {
      chatId: input.chatId,
      userId: input.authorId,
      OR: [{ lastReadMessageId: null }, { lastReadMessageId: { lt: row.id } }],
    },
    data: { lastReadMessageId: row.id },
  });
  return { ok: true, data: toMessageDto(row) };
}

/** The chat of a live (not deleted) message, to pick its queue; null if there is none. */
export async function liveMessageChatId(db: Db, messageId: number): Promise<number | null> {
  const m = await db.message.findFirst({
    where: { id: BigInt(messageId), deletedAt: null },
    select: { chatId: true },
  });
  return m?.chatId ?? null;
}

/**
 * Loads a live message `userId` may act on: they must be a member, and a frozen DM takes no
 * changes (it is read-only for both sides).
 */
async function loadForChange(db: Db, userId: number, messageId: number) {
  const m = await db.message.findFirst({
    where: { id: BigInt(messageId), deletedAt: null },
    select: { chatId: true, authorId: true, chat: { select: { type: true } } },
  });
  if (!m) return NOT_FOUND;
  const blocker = await postBlocker(db, userId, m.chatId);
  if (blocker === 'not_found') return NOT_FOUND;
  if (blocker) return { ok: false, error: DM_FROZEN_TEXT[blocker] } as const;
  return { ok: true, message: m } as const;
}

/** Edits a message's text; authors only (§2.5.4). */
export async function editMessage(
  db: Db,
  userId: number,
  messageId: number,
  text: string,
): Promise<Ack<MessageDto>> {
  const found = await loadForChange(db, userId, messageId);
  if (!found.ok) return found;
  if (found.message.authorId !== userId) {
    return { ok: false, error: 'You can only edit your own messages' };
  }
  const id = BigInt(messageId);
  const current = await db.message.findUniqueOrThrow({ where: { id }, select: messageSelect });
  if (current.text === text) return { ok: true, data: toMessageDto(current) };
  const row = await db.message.update({
    where: { id },
    data: { text, editedAt: new Date() },
    select: messageSelect,
  });
  return { ok: true, data: toMessageDto(row) };
}

/**
 * Deletes a message (§2.5.5): its author, or an admin/owner of the room it is in (DMs have no
 * admins). Soft delete: the text is wiped and the row is left out of history, but replies keep
 * pointing at it so they can say "message deleted". Its attachment row goes too; the caller
 * removes the returned files from disk.
 */
export async function deleteMessage(
  db: Db,
  userId: number,
  messageId: number,
): Promise<Ack<{ chatId: number; removedFiles: string[] }>> {
  const found = await loadForChange(db, userId, messageId);
  if (!found.ok) return found;
  const { chatId, authorId, chat } = found.message;
  if (authorId !== userId) {
    const role = chat.type === 'room' ? await memberRole(db, userId, chatId) : null;
    if (role !== 'admin' && role !== 'owner') {
      return { ok: false, error: 'You can only delete your own messages' };
    }
  }
  const id = BigInt(messageId);
  const removed = await db.$transaction(async (tx) => {
    await tx.message.update({ where: { id }, data: { text: '', deletedAt: new Date() } });
    const file = await tx.attachment.findUnique({ where: { messageId: id }, select: { storageKey: true } });
    if (file) await tx.attachment.delete({ where: { messageId: id } });
    return file ? [file.storageKey] : [];
  });
  return { ok: true, data: { chatId, removedFiles: removed } };
}

/** One page of a chat's history (deleted messages left out), returned oldest → newest. */
export async function loadHistory(
  db: Db,
  chatId: number,
  q: { before?: number; after?: number; limit: number },
): Promise<HistoryResponse> {
  const take = q.limit + 1; // one extra row tells whether there is more
  if (q.after !== undefined) {
    const rows = await db.message.findMany({
      where: { chatId, deletedAt: null, id: { gt: BigInt(q.after) } },
      orderBy: { id: 'asc' },
      take,
      select: messageSelect,
    });
    return { messages: rows.slice(0, q.limit).map(toMessageDto), hasMore: rows.length > q.limit };
  }
  const rows = await db.message.findMany({
    where: {
      chatId,
      deletedAt: null,
      ...(q.before !== undefined ? { id: { lt: BigInt(q.before) } } : {}),
    },
    orderBy: { id: 'desc' },
    take,
    select: messageSelect,
  });
  return {
    messages: rows.slice(0, q.limit).reverse().map(toMessageDto),
    hasMore: rows.length > q.limit,
  };
}
