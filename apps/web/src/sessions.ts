import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RevokeSessionsResponse, SessionsResponse } from '@chat/shared';
import { api } from './api';
import { markSignedOut } from './auth';
import { useSocket } from './socket';

const SESSIONS_KEY = ['sessions'] as const;

/** The user's active sessions; refetched on `sessions:changed` and on every reconnect. */
export function useSessions() {
  const qc = useQueryClient();
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    const refresh = () => void qc.invalidateQueries({ queryKey: SESSIONS_KEY });
    socket.on('sessions:changed', refresh);
    socket.on('connect', refresh);
    return () => {
      socket.off('sessions:changed', refresh);
      socket.off('connect', refresh);
    };
  }, [socket, qc]);
  return useQuery({
    queryKey: SESSIONS_KEY,
    queryFn: () => api<SessionsResponse>('GET', '/api/sessions'),
  });
}

/** Signs out the given sessions; including the current one signs this browser out. */
export function useRevokeSessions() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: number[]) => api<RevokeSessionsResponse>('POST', '/api/sessions/revoke', { ids }),
    onSuccess: ({ signedOut }) => {
      if (signedOut) markSignedOut(qc);
      else void qc.invalidateQueries({ queryKey: SESSIONS_KEY });
    },
  });
}
