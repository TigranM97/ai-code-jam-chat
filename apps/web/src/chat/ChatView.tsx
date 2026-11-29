import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  DM_FROZEN_TEXT,
  replyPreviewText,
  type ChatSummary,
  type HistoryResponse,
  type MessageDeletedEvent,
  type MessageDto,
} from '@chat/shared';
import { api } from '../api';
import { useCurrentUser } from '../auth';
import { chatLabel } from '../chats';
import { LeaveRoomDialog, RoomSettingsDialog } from '../rooms/RoomDialogs';
import { useSocket } from '../socket';
import { Composer, type ComposerMode } from './Composer';
import { DeleteMessageDialog, MessageItem, messageDomId } from './MessageItem';

/** Adds or replaces messages, keeping the list sorted by id and free of duplicates. */
function mergeMessages(prev: MessageDto[], incoming: MessageDto[]): MessageDto[] {
  if (incoming.length === 0) return prev;
  const lastId = prev.at(-1)?.id ?? 0;
  const sorted = [...incoming].sort((a, b) => a.id - b.id);
  // Common case: everything is newer than what we have.
  if (sorted[0]!.id > lastId) return [...prev, ...sorted];
  const byId = new Map(prev.map((m) => [m.id, m]));
  for (const m of sorted) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Applies an edit: the message itself and the quotes of it in replies. */
function applyEdit(prev: MessageDto[], edited: MessageDto): MessageDto[] {
  return prev.map((m) => {
    if (m.id === edited.id) return edited;
    if (m.replyTo?.id === edited.id) {
      return { ...m, replyTo: { ...m.replyTo, text: replyPreviewText(edited.text) } };
    }
    return m;
  });
}

/** Applies a delete: drops the message; replies now quote "message deleted". */
function applyDelete(prev: MessageDto[], id: number): MessageDto[] {
  return prev
    .filter((m) => m.id !== id)
    .map((m) => (m.replyTo?.id === id ? { ...m, replyTo: { ...m.replyTo, text: '', deleted: true } } : m));
}

const NEAR_BOTTOM_PX = 48;
const HIGHLIGHT_MS = 1500;

export function ChatView({ chat }: { chat: ChatSummary }) {
  const me = useCurrentUser();
  const { socket, connected } = useSocket();
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loaded = useRef<MessageDto[]>([]);
  loaded.current = messages;

  const add = useCallback((incoming: MessageDto[]) => {
    setMessages((prev) => mergeMessages(prev, incoming));
  }, []);

  const [mode, setMode] = useState<ComposerMode>(null);
  const [deleting, setDeleting] = useState<MessageDto | null>(null);

  // Live messages, edits and deletes + a resync on every (re)connect. The server subscribes the
  // socket to the chat during the handshake, so fetching after `connect` leaves no gap.
  useEffect(() => {
    if (!socket) return;
    let cancelled = false;
    const onNew = (m: MessageDto) => {
      if (m.chatId === chat.id) add([m]);
    };
    const onUpdated = (m: MessageDto) => {
      if (m.chatId !== chat.id) return;
      setMessages((prev) => applyEdit(prev, m));
      setMode((cur) => (cur?.message.id === m.id ? { ...cur, message: m } : cur));
    };
    const onDeleted = (e: MessageDeletedEvent) => {
      if (e.chatId !== chat.id) return;
      setMessages((prev) => applyDelete(prev, e.messageId));
      setMode((cur) => (cur?.message.id === e.messageId ? null : cur));
      setDeleting((cur) => (cur?.id === e.messageId ? null : cur));
    };
    const sync = async () => {
      try {
        const base = `/api/chats/${chat.id}/messages`;
        const have = loaded.current;
        if (have.length === 0) {
          const page = await api<HistoryResponse>('GET', base);
          if (!cancelled) add(page.messages);
        } else {
          // Re-read everything loaded (edits/deletes missed while offline) and catch up on new
          // messages, paging forward.
          const fresh: MessageDto[] = [];
          let after = have[0]!.id - 1;
          for (;;) {
            const page = await api<HistoryResponse>('GET', `${base}?after=${after}&limit=100`);
            if (cancelled) return;
            fresh.push(...page.messages);
            if (!page.hasMore || page.messages.length === 0) break;
            after = page.messages.at(-1)!.id;
          }
          // Keep live messages that arrived after the re-read covered them.
          const covered = Math.max(fresh.at(-1)?.id ?? 0, have.at(-1)!.id);
          setMessages((prev) =>
            mergeMessages(
              fresh,
              prev.filter((m) => m.id > covered),
            ),
          );
        }
        if (!cancelled) setLoadError(null);
      } catch {
        if (!cancelled) setLoadError('Could not load messages.');
      }
    };
    const onConnect = () => void sync();
    socket.on('message:new', onNew);
    socket.on('message:updated', onUpdated);
    socket.on('message:deleted', onDeleted);
    socket.on('connect', onConnect);
    if (socket.connected) void sync();
    return () => {
      cancelled = true;
      socket.off('message:new', onNew);
      socket.off('message:updated', onUpdated);
      socket.off('message:deleted', onDeleted);
      socket.off('connect', onConnect);
    };
  }, [socket, chat.id, add]);

  // Smart autoscroll: follow new messages only while the user is at the bottom.
  const listRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const forceScroll = useRef(false);
  const onScroll = () => {
    const el = listRef.current;
    if (el) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  };
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && (atBottom.current || forceScroll.current)) el.scrollTop = el.scrollHeight;
    forceScroll.current = false;
  }, [messages]);

  // Clicking a quote jumps to the original message and flashes it.
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const jumpTo = useCallback((id: number) => {
    const el = document.getElementById(messageDomId(id));
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setHighlighted(id);
  }, []);
  useEffect(() => {
    if (highlighted === null) return;
    const t = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS);
    return () => clearTimeout(t);
  }, [highlighted]);

  const onStored = useCallback(
    (m: MessageDto, kind: 'new' | 'edit') => {
      if (kind === 'new') {
        forceScroll.current = true;
        add([m]);
      } else {
        setMessages((prev) => applyEdit(prev, m));
      }
    },
    [add],
  );
  const onReply = useCallback((m: MessageDto) => setMode({ kind: 'reply', message: m }), []);
  const onEdit = useCallback((m: MessageDto) => setMode({ kind: 'edit', message: m }), []);
  const onEditLast = () => {
    const last = messages.findLast((m) => m.author?.id === me?.id);
    if (last) setMode({ kind: 'edit', message: last });
  };

  const [editingRoom, setEditingRoom] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const frozen = chat.dm?.frozen ?? null;
  const canAct = connected && !frozen;
  // §2.4.7: room admins and the owner may delete any message in their room.
  const moderator = chat.type === 'room' && (chat.role === 'admin' || chat.role === 'owner');
  const label = chatLabel(chat);
  useEffect(() => {
    if (frozen) setMode(null);
  }, [frozen]);

  return (
    <section className="chat" aria-label={`Chat ${label}`}>
      <header className="chat-header">
        <div className="chat-title">
          <h2 data-testid="chat-title">
            {chat.type === 'dm' ? `@ ${chat.dm?.peer?.username ?? 'Deleted user'}` : `# ${chat.name}`}
            {chat.visibility === 'private' && <span className="tag">private</span>}
            {frozen && <span className="tag">read-only</span>}
          </h2>
          {chat.description && (
            <p className="chat-desc" data-testid="chat-description">
              {chat.description}
            </p>
          )}
        </div>
        <span className={`status ${connected ? 'ok' : 'bad'}`} data-testid="connection-status">
          {connected ? 'Connected' : 'Reconnecting…'}
        </span>
        {chat.type === 'room' && chat.role === 'owner' && (
          <button type="button" className="secondary small" onClick={() => setEditingRoom(true)}>
            Settings
          </button>
        )}
        {chat.type === 'room' && chat.role !== 'owner' && (
          <button type="button" className="secondary small" onClick={() => setLeaving(true)}>
            Leave
          </button>
        )}
        {editingRoom && <RoomSettingsDialog chat={chat} onClose={() => setEditingRoom(false)} />}
        {leaving && <LeaveRoomDialog chat={chat} onClose={() => setLeaving(false)} />}
      </header>

      <div className="messages" ref={listRef} onScroll={onScroll} data-testid="messages">
        {loadError && (
          <p className="form-error" role="alert">
            {loadError}
          </p>
        )}
        {messages.length === 0 && !loadError && <p className="muted empty">No messages yet. Say hello 👋</p>}
        {messages.map((m) => {
          const mine = m.author !== null && m.author.id === me?.id;
          return (
            <MessageItem
              key={m.id}
              message={m}
              mine={mine}
              canDelete={mine || moderator}
              canAct={canAct}
              highlighted={highlighted === m.id || mode?.message.id === m.id}
              onReply={onReply}
              onEdit={onEdit}
              onDelete={setDeleting}
              onQuoteClick={jumpTo}
            />
          );
        })}
      </div>

      {frozen && (
        <p className="frozen-note" role="status" data-testid="dm-frozen">
          {DM_FROZEN_TEXT[frozen]}
        </p>
      )}
      <Composer chat={chat} mode={mode} onModeChange={setMode} onStored={onStored} onEditLast={onEditLast} />
      {deleting && <DeleteMessageDialog message={deleting} onClose={() => setDeleting(null)} />}
    </section>
  );
}
