// Presence (§2.2): online = active in at least one tab within the last minute; AFK = every open
// tab idle for more than a minute; offline = no open tabs (no connected sockets).

export type PresenceStatus = 'online' | 'afk' | 'offline';

/** A user with no interaction in any tab for longer than this is AFK. */
export const AFK_AFTER_MS = 60_000;

/**
 * Tabs report activity at most this often (first event right away, then one trailing event per
 * window). The first interaction after a quiet period is always sent immediately, so AFK → online
 * is instant; online → AFK is at most this late.
 */
export const ACTIVITY_REPORT_MS = 5_000;

/** Socket handshake `auth` payload: how long the tab has been idle, so a reconnect isn't "activity". */
export interface PresenceHandshake {
  idleMs?: number;
}

/** `presence:update` payload. */
export interface PresenceUpdate {
  userId: number;
  status: PresenceStatus;
}

export interface ChatMember {
  id: number;
  username: string;
  status: PresenceStatus;
  role: 'owner' | 'admin' | 'member';
}

/** GET /api/chats/:chatId/members */
export interface ChatMembersResponse {
  members: ChatMember[];
}
