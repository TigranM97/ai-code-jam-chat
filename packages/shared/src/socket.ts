// Socket.IO event contracts. The connection is authenticated with the same `sid` cookie as HTTP;
// a connection without a valid session is rejected with a connect_error of SOCKET_UNAUTHORIZED.

import type {
  DeleteMessageRequest,
  EditMessageRequest,
  MarkReadRequest,
  MessageDeletedEvent,
  MessageDto,
  SendMessageRequest,
  UnreadEvent,
} from './chat.js';
import type { PresenceUpdate } from './presence.js';

export const SOCKET_UNAUTHORIZED = 'unauthorized';

/** Result passed to a client event's acknowledgement callback. */
export type Ack<T> = { ok: true; data: T } | { ok: false; error: string };

/** Events the server emits to clients. */
export interface ServerToClientEvents {
  /** The connection's session was ended (sign out, or logged out from the sessions screen). */
  'session:ended': () => void;
  /** The user's session list changed (a sign-in, sign-out or revoke): refetch GET /api/sessions. */
  'sessions:changed': () => void;
  /** A new message in a chat this socket is subscribed to. Per chat, emitted in id order. */
  'message:new': (message: MessageDto) => void;
  /** A message's text was edited. Clients also refresh quotes of it in replies. */
  'message:updated': (message: MessageDto) => void;
  /** A message was deleted. Clients drop it and show quotes of it as "message deleted". */
  'message:deleted': (e: MessageDeletedEvent) => void;
  /** A user's presence changed; sent to everyone who shares a chat with them, and to friends. */
  'presence:update': (update: PresenceUpdate) => void;
  /**
   * The user's chat list is stale: they joined/left a chat, a chat's settings (name,
   * description, visibility) changed, or a DM froze/unfroze (friendship or user ban changed).
   * Clients refetch GET /api/chats.
   */
  'chats:changed': () => void;
  /**
   * Someone joined or left this chat, their role changed, or its ban list changed: refetch the
   * member list (and, for admins, the ban list).
   */
  'members:changed': (e: { chatId: number }) => void;
  /** The user's pending room invitations changed: refetch GET /api/invitations. */
  'invitations:changed': () => void;
  /** The user's friends or friend requests changed: refetch GET /api/friends. */
  'friends:changed': () => void;
  /** The user's read position in a chat moved (read in some tab): new unread state. */
  'chat:unread': (e: UnreadEvent) => void;
}

/** Events clients emit to the server. */
export interface ClientToServerEvents {
  /** Persists and fans out a message; the ack carries the stored message. */
  'message:send': (req: SendMessageRequest, ack: (res: Ack<MessageDto>) => void) => void;
  /** Edits one of the user's own messages; the ack carries the updated message. */
  'message:edit': (req: EditMessageRequest, ack: (res: Ack<MessageDto>) => void) => void;
  /** Deletes a message (author, or a room admin/owner in their room). */
  'message:delete': (req: DeleteMessageRequest, ack: (res: Ack<null>) => void) => void;
  /**
   * The user has seen a chat up to a message (it is open in a visible tab). Moves the read
   * position forward only; the user's tabs get `chat:unread`.
   */
  'chat:read': (req: MarkReadRequest, ack: (res: Ack<UnreadEvent>) => void) => void;
  /** The user interacted with this tab (throttled to ACTIVITY_REPORT_MS by the client). */
  'presence:activity': () => void;
}
