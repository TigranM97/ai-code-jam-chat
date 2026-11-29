import { z } from 'zod';

/** One of the user's active (not expired) sessions, for the sessions screen (§2.2.4). */
export interface SessionDto {
  id: number;
  userAgent: string | null;
  ip: string | null;
  /** "Keep me signed in" (30-day cookie) vs. a browser-session cookie. */
  persistent: boolean;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  /** The session making this request. */
  current: boolean;
}

/** GET /api/sessions — newest activity first, the current session included. */
export interface SessionsResponse {
  sessions: SessionDto[];
}

/** POST /api/sessions/revoke — signs out the given sessions of the caller (others' ids are ignored). */
export const revokeSessionsSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, 'Select at least one session').max(100),
});
export type RevokeSessionsRequest = z.input<typeof revokeSessionsSchema>;

/** Response of POST /api/sessions/revoke. */
export interface RevokeSessionsResponse {
  revoked: number;
  /** The caller's own session was among them: its cookie was cleared, it is signed out now. */
  signedOut: boolean;
}

/** "Chrome 131 on Windows"-style summary of a User-Agent header (best effort). */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return 'Unknown browser';
  const version = (re: RegExp) => ua.match(re)?.[1]?.split('.')[0];

  let browser: string | undefined;
  const browsers: [string, RegExp][] = [
    ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/],
    ['Opera', /(?:OPR|Opera)\/([\d.]+)/],
    ['Samsung Internet', /SamsungBrowser\/([\d.]+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/],
    ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/],
    ['Safari', /Version\/([\d.]+).*Safari\//],
  ];
  for (const [name, re] of browsers) {
    const v = version(re);
    if (v) {
      browser = `${name} ${v}`;
      break;
    }
  }
  if (!browser) {
    const tool = ua.match(/^([A-Za-z][\w.-]*)\/[\d.]+/);
    browser = tool && !tool[1]!.startsWith('Mozilla') ? tool[1]! : 'Unknown browser';
  }

  const systems: [string, RegExp][] = [
    ['Android', /Android/],
    ['iOS', /iPhone|iPad|iPod/],
    ['Windows', /Windows/],
    ['ChromeOS', /CrOS/],
    ['macOS', /Mac OS X|Macintosh/],
    ['Linux', /Linux/],
  ];
  const os = systems.find(([, re]) => re.test(ua))?.[0];
  return os ? `${browser} on ${os}` : browser;
}
