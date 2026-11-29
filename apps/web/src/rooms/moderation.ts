import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RoomBansResponse } from '@chat/shared';
import { api } from '../api';
import { useSocket } from '../socket';

const bansKey = (chatId: number) => ['room-bans', chatId] as const;

/** A room's ban list (admins only); refetched when the server reports a membership/ban change. */
export function useRoomBans(chatId: number) {
  const qc = useQueryClient();
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    const onMembers = (e: { chatId: number }) => {
      if (e.chatId === chatId) void qc.invalidateQueries({ queryKey: bansKey(chatId) });
    };
    socket.on('members:changed', onMembers);
    return () => {
      socket.off('members:changed', onMembers);
    };
  }, [socket, qc, chatId]);
  return useQuery({
    queryKey: bansKey(chatId),
    queryFn: () => api<RoomBansResponse>('GET', `/api/rooms/${chatId}/bans`),
  });
}

export type ModerationAction =
  | { kind: 'ban'; userId: number }
  | { kind: 'unban'; userId: number }
  | { kind: 'make-admin'; userId: number }
  | { kind: 'remove-admin'; userId: number };

/** Ban / unban / make admin / remove admin. The member list follows via `members:changed`. */
export function useModerate(chatId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: ModerationAction) => {
      const base = `/api/rooms/${chatId}`;
      switch (a.kind) {
        case 'ban':
          return api<void>('POST', `${base}/bans`, { userId: a.userId });
        case 'unban':
          return api<void>('DELETE', `${base}/bans/${a.userId}`);
        case 'make-admin':
          return api<void>('PUT', `${base}/admins/${a.userId}`);
        case 'remove-admin':
          return api<void>('DELETE', `${base}/admins/${a.userId}`);
      }
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: bansKey(chatId) }),
  });
}
