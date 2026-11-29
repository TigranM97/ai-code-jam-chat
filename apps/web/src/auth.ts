import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { AuthResponse, CurrentUser, LoginRequest, RegisterRequest } from '@chat/shared';
import { api, ApiRequestError } from './api';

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
