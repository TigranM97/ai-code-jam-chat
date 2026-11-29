import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type {
  ChatListResponse,
  ChatSummary,
  CreateRoomRequest,
  DmResponse,
  InvitationListResponse,
  InviteRequest,
  RoomCatalogResponse,
  RoomResponse,
  UpdateRoomRequest,
} from '@chat/shared';
import { api } from './api';
import { useSocket } from './socket';

export const chatKeys = {
  list: ['chats'] as const,
  catalog: (q: string) => ['rooms', q] as const,
  catalogAll: ['rooms'] as const,
  invitations: ['invitations'] as const,
};

/** The signed-in user's chats (rooms they are a member of, and DMs). */
export function useChats() {
  return useQuery({
    queryKey: chatKeys.list,
    queryFn: () => api<ChatListResponse>('GET', '/api/chats'),
  });
}

export function useRoomCatalog(q: string) {
  return useQuery({
    queryKey: chatKeys.catalog(q),
    queryFn: () => api<RoomCatalogResponse>('GET', `/api/rooms?q=${encodeURIComponent(q)}`),
    placeholderData: (prev) => prev,
  });
}

/** Refetches chat lists when the server says they changed, and after every reconnect. */
export function useChatsSync(): void {
  const qc = useQueryClient();
  const { socket } = useSocket();
  useEffect(() => {
    if (!socket) return;
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: chatKeys.list });
      void qc.invalidateQueries({ queryKey: chatKeys.catalogAll });
    };
    const refreshInvitations = () => void qc.invalidateQueries({ queryKey: chatKeys.invitations });
    const onConnect = () => {
      refresh();
      refreshInvitations();
    };
    socket.on('chats:changed', refresh);
    socket.on('invitations:changed', refreshInvitations);
    socket.on('connect', onConnect);
    return () => {
      socket.off('chats:changed', refresh);
      socket.off('invitations:changed', refreshInvitations);
      socket.off('connect', onConnect);
    };
  }, [socket, qc]);
}

/**
 * Puts a chat into the cached list right away (so navigating to it doesn't bounce while the
 * list refetches), then refetches lists to be sure.
 */
function useStoreChat() {
  const qc = useQueryClient();
  return (chat: ChatSummary) => {
    leftOnPurpose.delete(chat.id);
    qc.setQueryData<ChatListResponse>(chatKeys.list, (prev) =>
      prev
        ? {
            chats: prev.chats.some((c) => c.id === chat.id)
              ? prev.chats.map((c) => (c.id === chat.id ? chat : c))
              : [...prev.chats, chat],
          }
        : prev,
    );
    void qc.invalidateQueries({ queryKey: chatKeys.list });
    void qc.invalidateQueries({ queryKey: chatKeys.catalogAll });
  };
}

export function useJoinRoom() {
  const store = useStoreChat();
  return useMutation({
    mutationFn: (chatId: number) => api<RoomResponse>('POST', `/api/rooms/${chatId}/join`),
    onSuccess: store,
  });
}

/** Chats this tab left on purpose, so their disappearance isn't reported as "lost access". */
const leftOnPurpose = new Set<number>();
export const wasLeftOnPurpose = (chatId: number) => leftOnPurpose.has(chatId);

export function useLeaveRoom() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (chatId: number) => api<void>('POST', `/api/rooms/${chatId}/leave`),
    onSuccess: (_res, chatId) => {
      leftOnPurpose.add(chatId);
      qc.setQueryData<ChatListResponse>(chatKeys.list, (prev) =>
        prev ? { chats: prev.chats.filter((c) => c.id !== chatId) } : prev,
      );
      void qc.invalidateQueries({ queryKey: chatKeys.list });
      void qc.invalidateQueries({ queryKey: chatKeys.catalogAll });
    },
  });
}

export function useInvite(chatId: number) {
  return useMutation({
    mutationFn: (body: InviteRequest) => api<void>('POST', `/api/rooms/${chatId}/invitations`, body),
  });
}

export function useInvitations() {
  return useQuery({
    queryKey: chatKeys.invitations,
    queryFn: () => api<InvitationListResponse>('GET', '/api/invitations'),
  });
}

export function useAnswerInvitation() {
  const qc = useQueryClient();
  const store = useStoreChat();
  return useMutation({
    mutationFn: ({ id, accept }: { id: number; accept: boolean }) =>
      api<RoomResponse | undefined>('POST', `/api/invitations/${id}/${accept ? 'accept' : 'decline'}`),
    onSuccess: (room, { id }) => {
      qc.setQueryData<InvitationListResponse>(chatKeys.invitations, (prev) =>
        prev ? { invitations: prev.invitations.filter((i) => i.id !== id) } : prev,
      );
      if (room) store(room);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: chatKeys.invitations }),
  });
}

/** "# room" or "@ peer" — how a chat is named in titles and lists. */
export function chatLabel(chat: ChatSummary): string {
  return chat.type === 'dm' ? `@${chat.dm?.peer?.username ?? 'Deleted user'}` : `#${chat.name ?? ''}`;
}

/** Opens (creating on first use) the DM with a friend and navigates to it. */
export function useOpenDm() {
  const store = useStoreChat();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (userId: number) => api<DmResponse>('POST', `/api/dms/${userId}`),
    onSuccess: (chat) => {
      store(chat);
      void navigate(`/chats/${chat.id}`);
    },
  });
}

export function useCreateRoom() {
  const store = useStoreChat();
  return useMutation({
    mutationFn: (body: CreateRoomRequest) => api<RoomResponse>('POST', '/api/rooms', body),
    onSuccess: store,
  });
}

export function useUpdateRoom(chatId: number) {
  const store = useStoreChat();
  return useMutation({
    mutationFn: (body: UpdateRoomRequest) => api<RoomResponse>('PATCH', `/api/rooms/${chatId}`, body),
    onSuccess: store,
  });
}
