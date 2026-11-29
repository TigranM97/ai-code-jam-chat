import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  FriendRequestRequest,
  FriendRequestResponse,
  FriendsResponse,
  PresenceUpdate,
  UserBansResponse,
} from '@chat/shared';
import { api } from './api';
import { useSocket } from './socket';

/** `all` is a prefix: invalidating it refreshes friends and bans together. */
export const friendKeys = {
  all: ['friends'] as const,
  list: ['friends', 'list'] as const,
  bans: ['friends', 'bans'] as const,
};

/** Friends (with presence) and pending friend requests both ways. */
export function useFriends() {
  return useQuery({
    queryKey: friendKeys.list,
    queryFn: () => api<FriendsResponse>('GET', '/api/friends'),
  });
}

/** Users I banned (§2.3.5). */
export function useUserBans() {
  return useQuery({
    queryKey: friendKeys.bans,
    queryFn: () => api<UserBansResponse>('GET', '/api/user-bans'),
  });
}

/**
 * Keeps the friends query fresh: refetch on `friends:changed` and every reconnect; friends'
 * presence changes are applied to the cached list.
 */
export function useFriendsSync(): void {
  const qc = useQueryClient();
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    const refresh = () => void qc.invalidateQueries({ queryKey: friendKeys.all });
    const onPresence = ({ userId, status }: PresenceUpdate) =>
      qc.setQueryData<FriendsResponse>(friendKeys.list, (prev) =>
        prev?.friends.some((f) => f.id === userId && f.status !== status)
          ? { ...prev, friends: prev.friends.map((f) => (f.id === userId ? { ...f, status } : f)) }
          : prev,
      );
    socket.on('friends:changed', refresh);
    socket.on('connect', refresh);
    socket.on('presence:update', onPresence);
    return () => {
      socket.off('friends:changed', refresh);
      socket.off('connect', refresh);
      socket.off('presence:update', onPresence);
    };
  }, [socket, qc]);
}

function useInvalidateFriends() {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: friendKeys.all });
}

export function useSendFriendRequest() {
  const invalidate = useInvalidateFriends();
  return useMutation({
    mutationFn: (body: FriendRequestRequest) =>
      api<FriendRequestResponse>('POST', '/api/friends/requests', body),
    onSettled: invalidate,
  });
}

/** Accept (recipient), or decline / cancel (either side). */
export function useAnswerFriendRequest() {
  const invalidate = useInvalidateFriends();
  return useMutation({
    mutationFn: ({ id, accept }: { id: number; accept: boolean }) =>
      accept
        ? api<void>('POST', `/api/friends/requests/${id}/accept`)
        : api<void>('DELETE', `/api/friends/requests/${id}`),
    onSettled: invalidate,
  });
}

export function useBanUser() {
  const invalidate = useInvalidateFriends();
  return useMutation({
    mutationFn: (userId: number) => api<void>('PUT', `/api/user-bans/${userId}`),
    onSettled: invalidate,
  });
}

export function useUnbanUser() {
  const invalidate = useInvalidateFriends();
  return useMutation({
    mutationFn: (userId: number) => api<void>('DELETE', `/api/user-bans/${userId}`),
    onSettled: invalidate,
  });
}

export function useRemoveFriend() {
  const invalidate = useInvalidateFriends();
  return useMutation({
    mutationFn: (userId: number) => api<void>('DELETE', `/api/friends/${userId}`),
    onSettled: invalidate,
  });
}
