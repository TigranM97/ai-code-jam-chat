// Shared types, constants and zod schemas used by both server and web.

export const LIMITS = {
  messageTextBytes: 3 * 1024,
  fileBytes: 20 * 1024 * 1024,
  imageBytes: 3 * 1024 * 1024,
  afkAfterMs: 60_000,
} as const;

export type PresenceStatus = 'online' | 'afk' | 'offline';

/** GET /api/health */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  db: 'ok' | 'down';
  uptimeSec: number;
}
