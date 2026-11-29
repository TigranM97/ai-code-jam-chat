import { z } from 'zod';
import type { PresenceStatus } from './presence.js';

export const FRIEND_REQUEST_TEXT_MAX = 300;

/**
 * POST /api/friends/requests — send a friend request by username (§2.3.2), with an optional note.
 * If the other user already asked us, this accepts their request instead.
 */
export const friendRequestSchema = z.object({
  username: z.string().trim().min(1, 'Enter a username').max(64),
  text: z
    .string()
    .trim()
    .max(FRIEND_REQUEST_TEXT_MAX, `Message must be at most ${FRIEND_REQUEST_TEXT_MAX} characters`)
    .optional(),
});
export type FriendRequestRequest = z.input<typeof friendRequestSchema>;

export interface FriendRequestResponse {
  /** `requested`: a request is pending; `friends`: they had asked us, so we are friends now. */
  result: 'requested' | 'friends';
}

export interface UserRef {
  id: number;
  username: string;
}

export interface FriendDto extends UserRef {
  status: PresenceStatus;
  /** When the friendship started (ISO). */
  since: string;
}

export interface FriendRequestDto {
  id: number;
  /** The other side: the sender for incoming requests, the recipient for outgoing ones. */
  user: UserRef;
  text: string | null;
  createdAt: string;
}

/** GET /api/friends — friends (with presence) and pending requests both ways. */
export interface FriendsResponse {
  friends: FriendDto[];
  incoming: FriendRequestDto[];
  outgoing: FriendRequestDto[];
}

// Other endpoints, all 204:
// - POST   /api/friends/requests/:id/accept — recipient accepts (§2.3.3)
// - DELETE /api/friends/requests/:id        — recipient declines, or sender cancels
// - DELETE /api/friends/:userId             — remove a friend (§2.3.4)

/** A user the signed-in user has banned (§2.3.5). */
export interface UserBanDto {
  user: UserRef;
  createdAt: string;
}

/**
 * GET /api/user-bans — users I banned, newest first.
 * PUT /api/user-bans/:userId → 204: ban (idempotent). Ends the friendship and drops pending friend
 *   requests both ways; from then on neither side can send friend requests, room invitations or
 *   personal messages to the other, and their DM history becomes read-only.
 * DELETE /api/user-bans/:userId → 204: lift my ban (the friendship is not restored).
 */
export interface UserBansResponse {
  bans: UserBanDto[];
}
