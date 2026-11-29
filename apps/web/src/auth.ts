import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type {
  AuthResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  CurrentUser,
  DeleteAccountRequest,
  LoginRequest,
  PasswordResetConfirm,
  PasswordResetRequest,
  RegisterRequest,
} from '@chat/shared';
import { api, ApiRequestError } from './api';
import { errorText, toast } from './toast';

const ME_KEY = ['auth', 'me'] as const;

/** The signed-in user: `undefined` while loading, `null` when signed out. */
export function useCurrentUser(): CurrentUser | null | undefined {
  return useMeQuery().data;
}

/** The underlying `me` query, for callers that need its error state. */
export function useMeQuery() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async () => {
      try {
        return (await api<AuthResponse>('GET', '/api/auth/me')).user;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: Infinity,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: LoginRequest) => api<AuthResponse>('POST', '/api/auth/login', body),
    onSuccess: ({ user }) => qc.setQueryData(ME_KEY, user),
  });
}

export function useRegister() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: RegisterRequest) => api<AuthResponse>('POST', '/api/auth/register', body),
    onSuccess: ({ user }) => qc.setQueryData(ME_KEY, user),
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>('POST', '/api/auth/logout'),
    onSuccess: () => markSignedOut(qc),
    onError: (err) => {
      // The session already ended on the server: we are signed out either way.
      if (err instanceof ApiRequestError && err.status === 401) markSignedOut(qc);
      else toast.error(errorText(err, 'Could not sign out: the server did not respond. Try again.'));
    },
  });
}

/** Changes the password; the server keeps this session and signs out the others. */
export function useChangePassword() {
  return useMutation({
    mutationFn: (body: ChangePasswordRequest) =>
      api<ChangePasswordResponse>('POST', '/api/auth/password', body),
  });
}

export function useRequestPasswordReset() {
  return useMutation({
    mutationFn: (body: PasswordResetRequest) => api<void>('POST', '/api/auth/password-reset/request', body),
  });
}

/** Sets a new password from an emailed link. Every session of that user ends, so sign out here too. */
export function useResetPassword() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PasswordResetConfirm) => api<void>('POST', '/api/auth/password-reset', body),
    onSuccess: () => {
      if (qc.getQueryData(ME_KEY)) markSignedOut(qc);
    },
  });
}

/**
 * One-shot message for the sign-in page that can't travel in router state, because the redirect
 * to /login comes from the auth guard (e.g. after deleting the account).
 */
let loginNotice: string | null = null;
export function setLoginNotice(notice: string | null): void {
  loginNotice = notice;
}
export function peekLoginNotice(): string | null {
  return loginNotice;
}

/**
 * Deletes the account. The notice is set before the request: the server ends this tab's socket
 * session before it answers, so the guard may already be on /login when the response arrives.
 */
export function useDeleteAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: DeleteAccountRequest) => {
      setLoginNotice('Your account has been deleted.');
      return api<void>('DELETE', '/api/account', body);
    },
    onError: () => setLoginNotice(null),
    onSuccess: () => markSignedOut(qc),
  });
}

/** Local sign-out: drops the user's cached data and flips `me` to null (→ redirect to /login). */
export function markSignedOut(qc: QueryClient): void {
  // Keep the `me` query itself (mounted observers watch it).
  qc.removeQueries({ predicate: (q) => q.queryKey[0] !== ME_KEY[0] });
  qc.setQueryData(ME_KEY, null);
}

/** Re-checks the session with the server (e.g. after the socket was refused). */
export function recheckSession(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ queryKey: ME_KEY });
}
