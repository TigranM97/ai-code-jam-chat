import { z } from 'zod';
import type { AttachmentDto } from './attachments.js';
import type { UserRef } from './friends.js';

/** Name of the global public room every user can access (seeded by a migration). */
export const GENERAL_ROOM = 'general';

export const MESSAGE_TEXT_MAX_BYTES = 3 * 1024;
export const HISTORY_PAGE_SIZE = 50;

const encoder = new TextEncoder();
/** Size of a string in UTF-8 bytes (the 3 KB message limit is measured in bytes, not chars). */
export function utf8Bytes(s: string): number {
  return encoder.encode(s).length;
}

export const messageTextSchema = z
  .string()
  .refine((s) => s.trim().length > 0, 'Message is empty')
  .refine(
    (s) => utf8Bytes(s) <= MESSAGE_TEXT_MAX_BYTES,
    `Message is longer than ${MESSAGE_TEXT_MAX_BYTES / 1024} KB`,
  );

const idSchema = z.number().int().positive();

/** Socket `message:send` payload; `replyToId` must be a live message in the same chat. */
export const sendMessageSchema = z.object({
  chatId: idSchema,
  text: messageTextSchema,
  replyToId: idSchema.optional(),
});
export type SendMessageRequest = z.input<typeof sendMessageSchema>;

/** Socket `message:edit` payload (author only). */
export const editMessageSchema = z.object({ messageId: idSchema, text: messageTextSchema });
export type EditMessageRequest = z.input<typeof editMessageSchema>;

/** Socket `message:delete` payload (author; room admins/owner for any message in their room). */
export const deleteMessageSchema = z.object({ messageId: idSchema });
export type DeleteMessageRequest = z.input<typeof deleteMessageSchema>;

/** Live `message:deleted` event. */
export interface MessageDeletedEvent {
  chatId: number;
  messageId: number;
}

/** Quoted text in a reply is cut to this many characters (the full message is a click away). */
export const REPLY_PREVIEW_CHARS = 200;

/** Quote text for a message: its text cut to the preview length, or its file name if it has no text. */
export function replyPreviewText(text: string, attachmentName?: string | null): string {
  if (!text && attachmentName) return `📎 ${attachmentName}`;
  return text.length > REPLY_PREVIEW_CHARS ? `${text.slice(0, REPLY_PREVIEW_CHARS)}…` : text;
}

export type ChatType = 'room' | 'dm';

/**
 * Why a DM is read-only (§2.3.5–2.3.6): the two users are no longer friends, I banned them, they
 * banned me, or their account is gone. History stays readable; sending is refused.
 */
export type DmFrozenReason = 'not_friends' | 'you_banned' | 'banned_you' | 'deleted';

/** Shown in the frozen DM and returned as the `message:send` error. */
export const DM_FROZEN_TEXT: Record<DmFrozenReason, string> = {
  not_friends: 'You are not friends anymore, so this conversation is read-only.',
  you_banned: 'You banned this user, so this conversation is read-only.',
  banned_you: 'This user has blocked contact with you, so this conversation is read-only.',
  deleted: 'This account was deleted, so this conversation is read-only.',
};

export interface DmInfo {
  /** The other participant; null once their account is deleted. */
  peer: UserRef | null;
  /** null while both may write. */
  frozen: DmFrozenReason | null;
}

export interface ChatSummary {
  id: number;
  type: ChatType;
  /** Room name; null for DMs. */
  name: string | null;
  /** Room description ('' for DMs). */
  description: string;
  /** Rooms only; null for DMs. */
  visibility: 'public' | 'private' | null;
  /** The signed-in user's role in this chat. */
  role: 'owner' | 'admin' | 'member';
  /** DMs only; null for rooms. */
  dm: DmInfo | null;
  /** Unread messages from others (§2.7), capped at UNREAD_CAP. */
  unread: number;
  /** Newest message this user has read here; null if none yet. */
  lastReadMessageId: number | null;
}

/** Unread counts stop at this value; the UI shows it as "99+". */
export const UNREAD_CAP = 100;

/** "99+" style label for an unread count. */
export function unreadLabel(n: number): string {
  return n >= UNREAD_CAP ? `${UNREAD_CAP - 1}+` : String(n);
}

/** Socket `chat:read` payload: the user has seen `chatId` up to `messageId`. */
export const markReadSchema = z.object({ chatId: idSchema, messageId: idSchema });
export type MarkReadRequest = z.input<typeof markReadSchema>;

/** Live `chat:unread` event: a chat's unread state for this user changed (e.g. read in another tab). */
export interface UnreadEvent {
  chatId: number;
  unread: number;
  lastReadMessageId: number | null;
}

/** GET /api/chats — chats the signed-in user can open. */
export interface ChatListResponse {
  chats: ChatSummary[];
}

/**
 * POST /api/dms/:userId → ChatSummary: opens the DM with that user, creating it on first use
 * (both must be friends with no ban either way, else 403). An existing DM is returned even when
 * frozen, so its history stays readable.
 */
export type DmResponse = ChatSummary;

export interface MessageAuthor {
  id: number;
  username: string;
}

/** The message a reply refers to, as quoted above the reply. */
export interface ReplyPreview {
  id: number;
  author: MessageAuthor | null;
  /** Cut with `replyPreviewText`; '' once deleted. */
  text: string;
  /** The quoted message was deleted: show a "message deleted" placeholder. */
  deleted: boolean;
}

export interface MessageDto {
  id: number;
  chatId: number;
  /** null when the author's account was deleted. */
  author: MessageAuthor | null;
  /** May be '' for a message that only carries an attachment. */
  text: string;
  replyTo: ReplyPreview | null;
  attachment: AttachmentDto | null;
  createdAt: string;
  /** Set when the text was edited ("edited" mark). */
  editedAt: string | null;
}

/**
 * GET /api/chats/:chatId/messages?before=<id>|after=<id>&limit=<n>
 * - no cursor: newest page; `before`: older history (infinite scroll); `after`: catch-up after
 *   a reconnect. Messages are always returned oldest → newest.
 */
export const historyQuerySchema = z
  .object({
    before: z.coerce.number().int().positive().optional(),
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(HISTORY_PAGE_SIZE),
  })
  .refine((q) => q.before === undefined || q.after === undefined, 'Use either before or after');

export interface HistoryResponse {
  messages: MessageDto[];
  /** More messages exist beyond this page (older for newest/`before`, newer for `after`). */
  hasMore: boolean;
}
