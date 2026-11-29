import { useEffect, useRef, useState } from 'react';
import type {
  ChatMember,
  ChatMembersResponse,
  ChatSummary,
  PresenceStatus,
  PresenceUpdate,
} from '@chat/shared';
import { api } from '../api';
import { useCurrentUser } from '../auth';
import { AddFriendDialog, STATUS_LABEL } from '../contacts/Contacts';
import { useFriends, useUserBans } from '../friends';
import { ManageRoomDialog } from '../rooms/ManageRoomDialog';
import { InviteDialog } from '../rooms/RoomDialogs';
import { useSocket } from '../socket';

const STATUS_ORDER: Record<PresenceStatus, number> = { online: 0, afk: 1, offline: 2 };

/**
 * Chat members with live presence: a snapshot on every (re)connect and membership change, then
 * `presence:update`s.
 */
export function MemberList({ chat }: { chat: ChatSummary }) {
  const chatId = chat.id;
  const { socket } = useSocket();
  const [inviting, setInviting] = useState(false);
  const [managing, setManaging] = useState(false);
  const moderator = chat.type === 'room' && (chat.role === 'owner' || chat.role === 'admin');
  const [befriending, setBefriending] = useState<string | null>(null);
  const me = useCurrentUser()?.id;
  const friends = useFriends().data;
  const bans = useUserBans().data;
  // Friends, people with a pending request either way and users I banned get no "Add friend".
  const known = new Set(
    [
      ...(friends?.friends ?? []),
      ...(friends?.incoming ?? []).map((r) => r.user),
      ...(friends?.outgoing ?? []).map((r) => r.user),
      ...(bans?.bans ?? []).map((b) => b.user),
    ].map((u) => u.id),
  );
  const [members, setMembers] = useState<ChatMember[]>([]);
  const [error, setError] = useState(false);
  const membersRef = useRef(members);
  membersRef.current = members;

  useEffect(() => {
    if (!socket) return;
    let cancelled = false;
    // Updates that arrive while a snapshot is in flight win over it (they may be newer).
    let inFlight: Map<number, PresenceStatus> | null = null;

    const apply = (list: ChatMember[], changes: Map<number, PresenceStatus>) =>
      list.map((m) => {
        const status = changes.get(m.id);
        return status && status !== m.status ? { ...m, status } : m;
      });

    const load = async () => {
      const pending = (inFlight = new Map());
      try {
        const res = await api<ChatMembersResponse>('GET', `/api/chats/${chatId}/members`);
        if (cancelled || inFlight !== pending) return;
        setMembers(apply(res.members, pending));
        setError(false);
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (inFlight === pending) inFlight = null;
      }
    };

    const onPresence = ({ userId, status }: PresenceUpdate) => {
      if (inFlight) {
        inFlight.set(userId, status);
      } else if (!membersRef.current.some((m) => m.id === userId)) {
        // Someone we don't know yet (e.g. just registered): reload the list.
        void load();
        return;
      }
      setMembers((prev) => apply(prev, new Map([[userId, status]])));
    };
    const onConnect = () => void load();
    const onMembers = (e: { chatId: number }) => {
      if (e.chatId === chatId) void load();
    };

    socket.on('presence:update', onPresence);
    socket.on('members:changed', onMembers);
    socket.on('connect', onConnect);
    if (socket.connected) void load();
    return () => {
      cancelled = true;
      socket.off('presence:update', onPresence);
      socket.off('members:changed', onMembers);
      socket.off('connect', onConnect);
    };
  }, [socket, chatId]);

  const sorted = [...members].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.username.localeCompare(b.username),
  );
  const online = members.filter((m) => m.status !== 'offline').length;
  const owner = members.find((m) => m.role === 'owner');
  const admins = sorted.filter((m) => m.role === 'admin');

  return (
    <aside className="members-panel" aria-label="Members">
      {chat.type === 'room' && (
        <dl className="room-info" data-testid="room-info">
          <div>
            <dt>Room</dt>
            <dd>{chat.visibility === 'private' ? 'Private' : 'Public'}</dd>
          </div>
          {owner && (
            <div>
              <dt>Owner</dt>
              <dd data-testid="room-owner">{owner.username}</dd>
            </div>
          )}
          {admins.length > 0 && (
            <div>
              <dt>Admins</dt>
              <dd data-testid="room-admins">{admins.map((a) => a.username).join(', ')}</dd>
            </div>
          )}
        </dl>
      )}
      <h3>
        Members{' '}
        <span className="muted">
          {online} / {members.length} online
        </span>
      </h3>
      {error && (
        <p className="form-error" role="alert">
          Could not load members.
        </p>
      )}
      <ul className="member-list" data-testid="members">
        {sorted.map((m) => (
          <li key={m.id} data-testid="member" data-username={m.username} data-status={m.status}>
            <span
              className={`presence-dot ${m.status}`}
              role="img"
              aria-label={STATUS_LABEL[m.status]}
              title={STATUS_LABEL[m.status]}
            />
            <span className="member-name">{m.username}</span>
            {m.role !== 'member' && (
              <span className={`role-badge ${m.role}`} data-testid="member-role">
                {m.role}
              </span>
            )}
            {m.status === 'afk' && <span className="member-badge">AFK</span>}
            {m.id !== me && !known.has(m.id) && (
              <button
                type="button"
                className="secondary member-action"
                aria-label={`Add ${m.username} as friend`}
                title="Add friend"
                onClick={() => setBefriending(m.username)}
              >
                +
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="side-actions">
        {chat.type === 'room' && chat.visibility === 'private' && (
          <button type="button" className="secondary small" onClick={() => setInviting(true)}>
            Invite user
          </button>
        )}
        {moderator && (
          <button type="button" className="secondary small" onClick={() => setManaging(true)}>
            Manage room
          </button>
        )}
      </div>
      {inviting && <InviteDialog chat={chat} onClose={() => setInviting(false)} />}
      {/* Closes by itself if the user stops being an admin meanwhile. */}
      {managing && moderator && (
        <ManageRoomDialog chat={chat} members={members} onClose={() => setManaging(false)} />
      )}
      {befriending && <AddFriendDialog username={befriending} onClose={() => setBefriending(null)} />}
    </aside>
  );
}
