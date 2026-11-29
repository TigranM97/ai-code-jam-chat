import { z } from 'zod';
import type { ChatSummary } from './chat.js';

export const ROOM_NAME_MIN = 2;
export const ROOM_NAME_MAX = 40;
export const ROOM_DESCRIPTION_MAX = 500;
export const CATALOG_PAGE_SIZE = 100;

export const roomVisibilitySchema = z.enum(['public', 'private']);
export type RoomVisibility = z.infer<typeof roomVisibilitySchema>;
export type MemberRole = 'owner' | 'admin' | 'member';

/** Letters, digits, spaces, `-`, `_` and `.`; starts with a letter or digit. Unique case-insensitively. */
export const roomNameSchema = z
  .string()
  .trim()
  .min(ROOM_NAME_MIN, `Room name must be at least ${ROOM_NAME_MIN} characters`)
  .max(ROOM_NAME_MAX, `Room name must be at most ${ROOM_NAME_MAX} characters`)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u,
    'Use letters, digits, spaces, "-", "_" or "." (start with a letter or digit)',
  );

export const roomDescriptionSchema = z
  .string()
  .trim()
  .max(ROOM_DESCRIPTION_MAX, `Description must be at most ${ROOM_DESCRIPTION_MAX} characters`);

/** POST /api/rooms → ChatSummary (the new room; the creator is its owner). */
export const createRoomSchema = z.object({
  name: roomNameSchema,
  description: roomDescriptionSchema.default(''),
  visibility: roomVisibilitySchema.default('public'),
});
export type CreateRoomRequest = z.input<typeof createRoomSchema>;

/** PATCH /api/rooms/:chatId (owner only) → ChatSummary. */
export const updateRoomSchema = z
  .object({
    name: roomNameSchema.optional(),
    description: roomDescriptionSchema.optional(),
    visibility: roomVisibilitySchema.optional(),
  })
  .refine((r) => Object.values(r).some((v) => v !== undefined), 'Nothing to update');
export type UpdateRoomRequest = z.input<typeof updateRoomSchema>;

/** GET /api/rooms?q= — public room catalog, searched by name and description. */
export const roomCatalogQuerySchema = z.object({
  q: z.string().trim().max(100).default(''),
});

export interface RoomCatalogEntry {
  id: number;
  name: string;
  description: string;
  memberCount: number;
  /** The signed-in user is already a member. */
  joined: boolean;
}

export interface RoomCatalogResponse {
  rooms: RoomCatalogEntry[];
  /** More rooms match than were returned (refine the search). */
  hasMore: boolean;
}

export type RoomResponse = ChatSummary;

/** POST /api/rooms/:chatId/invitations — invite a user to a private room (any member may). */
export const inviteSchema = z.object({
  username: z.string().trim().min(1, 'Enter a username').max(64),
});
export type InviteRequest = z.input<typeof inviteSchema>;

/** A pending invitation addressed to the signed-in user. */
export interface InvitationDto {
  id: number;
  room: { id: number; name: string; description: string };
  /** null if the inviter's account was deleted. */
  inviter: { id: number; username: string } | null;
  createdAt: string;
}

/** GET /api/invitations */
export interface InvitationListResponse {
  invitations: InvitationDto[];
}

/**
 * Moderation (§2.4.7–2.4.8), all 204 on success:
 * - POST   /api/rooms/:chatId/bans { userId }  — ban (= remove from room); admins ban members,
 *                                               the owner also bans admins; nobody bans the owner
 * - DELETE /api/rooms/:chatId/bans/:userId     — unban (admins)
 * - PUT    /api/rooms/:chatId/admins/:userId   — make a member an admin (admins)
 * - DELETE /api/rooms/:chatId/admins/:userId   — remove admin rights (admins; never the owner)
 * - DELETE /api/rooms/:chatId                  — delete the room with its messages (owner)
 */
export const banSchema = z.object({ userId: z.number().int().positive() });
export type BanRequest = z.input<typeof banSchema>;

export interface RoomBanDto {
  user: { id: number; username: string };
  /** null if the admin's account was deleted. */
  bannedBy: { id: number; username: string } | null;
  createdAt: string;
}

/** GET /api/rooms/:chatId/bans (admins) — newest first. */
export interface RoomBansResponse {
  bans: RoomBanDto[];
}

// Joining (POST /api/rooms/:chatId/join) and accepting (POST /api/invitations/:id/accept) return
// the joined room as a ChatSummary; leaving (POST /api/rooms/:chatId/leave) and declining
// (POST /api/invitations/:id/decline) return 204.
