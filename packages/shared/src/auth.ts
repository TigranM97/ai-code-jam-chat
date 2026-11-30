import { z } from 'zod';

export const USERNAME_RE = /^[A-Za-z0-9_.-]+$/;

export const emailSchema = z
  .string()
  .trim()
  .max(254, 'Email is too long')
  .pipe(z.email('Enter a valid email'))
  .transform((s) => s.toLowerCase());

export const usernameSchema = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters')
  .max(32, 'Username must be at most 32 characters')
  .regex(USERNAME_RE, 'Use only letters, digits, "_", "-" and "."');

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** Password policy for new passwords; the register form shows these as a live checklist. */
export const PASSWORD_RULES = [
  {
    id: 'length',
    label: `At least ${PASSWORD_MIN} characters`,
    test: (p: string) => p.length >= PASSWORD_MIN,
  },
  { id: 'lower', label: 'A lowercase letter', test: (p: string) => /\p{Ll}/u.test(p) },
  { id: 'upper', label: 'An uppercase letter', test: (p: string) => /\p{Lu}/u.test(p) },
  { id: 'digit', label: 'A number', test: (p: string) => /\p{Nd}/u.test(p) },
  {
    id: 'symbol',
    label: 'A symbol (e.g. ! @ # $ %)',
    test: (p: string) => /[^\p{L}\p{N}\s]/u.test(p),
  },
] as const;

/** Labels of the rules a password fails (empty when it is acceptable). */
export function failedPasswordRules(password: string): string[] {
  return PASSWORD_RULES.filter((r) => !r.test(password)).map((r) => r.label);
}

export const passwordSchema = z
  .string()
  .max(PASSWORD_MAX, `Password must be at most ${PASSWORD_MAX} characters`)
  .superRefine((p, ctx) => {
    const failed = failedPasswordRules(p);
    if (failed.length) {
      ctx.addIssue({
        code: 'custom',
        message: `Password needs: ${failed.map((l) => l.toLowerCase()).join(', ')}`,
      });
    }
  });

/** POST /api/auth/register */
export const registerSchema = z.object({
  email: emailSchema,
  username: usernameSchema,
  password: passwordSchema,
});
export type RegisterRequest = z.input<typeof registerSchema>;

/** POST /api/auth/login */
export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Enter your password').max(128),
  /** "Keep me signed in": persistent 30-day cookie instead of a browser-session cookie. */
  keepSignedIn: z.boolean().optional().default(false),
});
export type LoginRequest = z.input<typeof loginSchema>;

/** POST /api/auth/password — change the password while signed in. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password').max(PASSWORD_MAX),
  newPassword: passwordSchema,
});
export type ChangePasswordRequest = z.input<typeof changePasswordSchema>;

/** Response of POST /api/auth/password: how many other sessions were signed out. */
export interface ChangePasswordResponse {
  signedOutSessions: number;
}

/** POST /api/auth/password-reset/request — email a reset link (always 204, known email or not). */
export const passwordResetRequestSchema = z.object({ email: emailSchema });
export type PasswordResetRequest = z.input<typeof passwordResetRequestSchema>;

/** POST /api/auth/password-reset — set a new password with the token from the emailed link. */
export const passwordResetSchema = z.object({
  token: z.string().min(1, 'The reset link is incomplete').max(200),
  password: passwordSchema,
});
export type PasswordResetConfirm = z.input<typeof passwordResetSchema>;

/** DELETE /api/account — confirmed with the current password. */
export const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Enter your password').max(PASSWORD_MAX),
});
export type DeleteAccountRequest = z.input<typeof deleteAccountSchema>;

/** How long an emailed reset link works. */
export const PASSWORD_RESET_TTL_MINUTES = 60;

/** The signed-in user, as returned by register/login/me. */
export interface CurrentUser {
  id: number;
  email: string;
  username: string;
  /** Site admin (ADMIN_USERNAMES on the server): sees the XMPP dashboard. Set by /api/auth/*. */
  isAdmin?: boolean;
}

/** Response of POST /api/auth/register, POST /api/auth/login, GET /api/auth/me */
export interface AuthResponse {
  user: CurrentUser;
}
