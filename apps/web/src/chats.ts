import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import {
  UNREAD_CAP,
  type ChatListResponse,
  type ChatSummary,
  type CreateRoomRequest,
  type DmResponse,
  type InvitationListResponse,
  type InviteRequest,
  type MessageDeletedEvent,
  type MessageDto,
  type RoomCatalogResponse,
  type RoomResponse,
  type UnreadEvent,
  type UpdateRoomRequest,
} from '@chat/shared';
import { api } from './api';
import { useCurrentUser } from './auth';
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

/** Whether this tab is visible (a chat open in a hidden tab is not being read). */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

function patchChat(qc: QueryClient, chatId: number, fn: (c: ChatSummary) => ChatSummary): void {
  qc.setQueryData<ChatListResponse>(chatKeys.list, (prev) =>
    prev ? { chats: prev.chats.map((c) => (c.id === chatId ? fn(c) : c)) } : prev,
  );
}

/**
 * Keeps the unread counts in the cached chat list live (§2.7): new messages from others count up
 * unless the chat is open in this visible tab (ChatView marks those read), own messages mean the
 * chat is read, deleting an unread message counts down, and `chat:unread` (a read in any tab)
 * sets the server's state. The list refetch on `chats:changed`/reconnect resets to exact counts.
 */
export function useUnreadSync(openChatId: number | null): void {
  const qc = useQueryClient();
  const { socket } = useSocket();
  const myId = useCurrentUser()?.id;
  const open = useRef(openChatId);
  open.current = openChatId;
  useEffect(() => {
    if (!socket || myId === undefined) return;
    const onNew = (m: MessageDto) => {
      if (m.author?.id === myId) {
        patchChat(qc, m.chatId, (c) => ({
          ...c,
          unread: 0,
          lastReadMessageId: Math.max(c.lastReadMessageId ?? 0, m.id),
        }));
        return;
      }
      if (open.current === m.chatId && document.visibilityState === 'visible') return;
      patchChat(qc, m.chatId, (c) =>
        m.id > (c.lastReadMessageId ?? 0) ? { ...c, unread: Math.min(c.unread + 1, UNREAD_CAP) } : c,
      );
    };
    const onDeleted = (e: MessageDeletedEvent) => {
      patchChat(qc, e.chatId, (c) =>
        // At the cap the real count is unknown, so leave it.
        e.messageId > (c.lastReadMessageId ?? 0) && c.unread > 0 && c.unread < UNREAD_CAP
          ? { ...c, unread: c.unread - 1 }
          : c,
      );
    };
    const onUnread = (e: UnreadEvent) => {
      patchChat(qc, e.chatId, (c) =>
        (e.lastReadMessageId ?? 0) < (c.lastReadMessageId ?? 0)
          ? c
          : { ...c, unread: e.unread, lastReadMessageId: e.lastReadMessageId },
      );
    };
    socket.on('message:new', onNew);
    socket.on('message:deleted', onDeleted);
    socket.on('chat:unread', onUnread);
    return () => {
      socket.off('message:new', onNew);
      socket.off('message:deleted', onDeleted);
      socket.off('chat:unread', onUnread);
    };
  }, [socket, qc, myId]);
}

/** Delay before telling the server a chat was read; new messages meanwhile go in the same report. */
const MARK_READ_DELAY_MS = 300;

/**
 * Marks the open chat read up to its newest loaded message while this tab is visible, so its
 * unread indicator clears on open and stays cleared (§2.7). Reports are throttled, not debounced,
 * so a busy chat still gets them.
 */
export function useMarkRead(chat: ChatSummary, newestId: number | null): void {
  const qc = useQueryClient();
  const { socket, connected } = useSocket();
  const visible = useDocumentVisible();
  const newest = useRef(newestId);
  newest.current = newestId;
  const behind = newestId !== null && (newestId > (chat.lastReadMessageId ?? 0) || chat.unread > 0);
  useEffect(() => {
    if (!socket || !connected || !visible || !behind) return;
    const t = setTimeout(() => {
      const messageId = newest.current;
      if (messageId === null) return;
      patchChat(qc, chat.id, (c) => ({
        ...c,
        unread: 0,
        lastReadMessageId: Math.max(c.lastReadMessageId ?? 0, messageId),
      }));
      socket.emit('chat:read', { chatId: chat.id, messageId }, () => {});
    }, MARK_READ_DELAY_MS);
    return () => clearTimeout(t);
  }, [socket, connected, visible, behind, chat.id, qc]);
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

/** Owner deletes the room; like leaving, its disappearance isn't reported as "lost access". */
export function useDeleteRoom() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (chatId: number) => api<void>('DELETE', `/api/rooms/${chatId}`),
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
