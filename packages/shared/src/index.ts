// Shared types, constants and zod schemas used by both server and web.

import { MESSAGE_TEXT_MAX_BYTES } from './chat.js';
import { AFK_AFTER_MS } from './presence.js';

export * from './auth.js';
export * from './chat.js';
export * from './friends.js';
export * from './presence.js';
export * from './rooms.js';
export * from './socket.js';

export const LIMITS = {
  messageTextBytes: MESSAGE_TEXT_MAX_BYTES,
  fileBytes: 20 * 1024 * 1024,
  imageBytes: 3 * 1024 * 1024,
  afkAfterMs: AFK_AFTER_MS,
} as const;

/** GET /api/health */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  db: 'ok' | 'down';
  uptimeSec: number;
}

/** Body of every 4xx/5xx JSON response from the API. */
export interface ApiError {
  error: string;
  /** Per-field validation messages, when the request body was invalid. */
  fields?: Record<string, string>;
}
