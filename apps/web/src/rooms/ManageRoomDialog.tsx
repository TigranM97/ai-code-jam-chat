import { useId, useState, type ReactNode } from 'react';
import type { ChatMember, ChatSummary } from '@chat/shared';
import { useCurrentUser } from '../auth';
import { STATUS_LABEL } from '../contacts/Contacts';
import { errorsFrom } from '../forms';
import { Modal } from '../Modal';
import { useModerate, useRoomBans, type ModerationAction } from './moderation';
import { DeleteRoomSection, InviteForm, RoomSettingsForm } from './RoomDialogs';

export const MANAGE_TABS = ['Members', 'Admins', 'Banned users', 'Invitations', 'Settings'] as const;
export type ManageTab = (typeof MANAGE_TABS)[number];

const ROLE_LABEL: Record<ChatMember['role'], string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const ROLE_ORDER: Record<ChatMember['role'], number> = { owner: 0, admin: 1, member: 2 };

const formatDate = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

interface TabProps {
  members: ChatMember[];
  me: number | undefined;
  isOwner: boolean;
  busy: boolean;
  act: (a: ModerationAction) => void;
  /** Asks to ban `m`; "remove" is the same action (§2.4.8: removal is a ban), worded as removal. */
  onBan: (m: ChatMember, mode?: 'ban' | 'remove') => void;
}

/**
 * "Manage room" (§4.5) for admins and the owner: Members / Admins / Banned users / Invitations /
 * Settings. Buttons follow the moderation matrix (PLAN → Assumptions); the server enforces it.
 * `members` is the member list's live data (presence and membership changes included).
 */
export function ManageRoomDialog({
  chat,
  members,
  initialTab = 'Members',
  onClose,
}: {
  chat: ChatSummary;
  members: ChatMember[];
  initialTab?: ManageTab;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ManageTab>(initialTab);
  const ids = useId();
  const me = useCurrentUser()?.id;
  const isOwner = chat.role === 'owner';
  const moderate = useModerate(chat.id);
  /** Ban waiting for confirmation (removing a member = banning them, §2.4.8). */
  const [confirmBan, setConfirmBan] = useState<(ChatMember & { mode: 'ban' | 'remove' }) | null>(null);
  const act = (a: ModerationAction) => moderate.mutate(a, { onSuccess: () => setConfirmBan(null) });
  const busy = moderate.isPending;
  const error = moderate.error ? errorsFrom(moderate.error).form : null;
  const props: TabProps = {
    members,
    me,
    isOwner,
    busy,
    act,
    onBan: (m, mode = 'ban') => setConfirmBan({ ...m, mode }),
  };

  let body: ReactNode;
  switch (tab) {
    case 'Members':
      body = <MembersTab {...props} />;
      break;
    case 'Admins':
      body = <AdminsTab {...props} />;
      break;
    case 'Banned users':
      body = <BansTab chatId={chat.id} busy={busy} onUnban={(userId) => act({ kind: 'unban', userId })} />;
      break;
    case 'Invitations':
      body =
        chat.visibility === 'private' ? (
          <InviteForm chat={chat} />
        ) : (
          <p className="modal-text">
            This room is public: anyone can join it from the catalog, so it needs no invitations.
          </p>
        );
      break;
    case 'Settings':
      body = isOwner ? (
        <>
          <RoomSettingsForm chat={chat} />
          <DeleteRoomSection chat={chat} />
        </>
      ) : (
        <p className="modal-text">Only the room owner can change the settings or delete the room.</p>
      );
  }

  return (
    <Modal title={`Manage room: #${chat.name}`} onClose={onClose} wide>
      <div className="tabs" role="tablist" aria-label="Manage room">
        {MANAGE_TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`${ids}-${t}`}
            aria-selected={tab === t}
            aria-controls={`${ids}-panel`}
            className={tab === t ? 'selected' : undefined}
            onClick={() => {
              setTab(t);
              setConfirmBan(null);
              moderate.reset();
            }}
          >
            {t}
          </button>
        ))}
      </div>
      <div className="tab-panel" role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-${tab}`}>
        {confirmBan && (
          <div className="confirm-bar">
            {confirmBan.mode === 'remove' ? (
              <span>
                Remove <strong>{confirmBan.username}</strong> from the room? Removal counts as a ban: they
                lose access to its messages and files and can’t rejoin until unbanned.
              </span>
            ) : (
              <span>
                Ban <strong>{confirmBan.username}</strong>? They are removed from the room, lose access to its
                messages and can’t rejoin until unbanned.
              </span>
            )}
            <div className="modal-actions">
              <button type="button" className="secondary small" onClick={() => setConfirmBan(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="danger small"
                disabled={busy}
                onClick={() => act({ kind: 'ban', userId: confirmBan.id })}
              >
                {confirmBan.mode === 'remove' ? 'Remove from room' : 'Ban user'}
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}
        {body}
      </div>
    </Modal>
  );
}

function MembersTab({ members, me, isOwner, busy, act, onBan }: TabProps) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const shown = members
    .filter((m) => m.username.toLowerCase().includes(query))
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.username.localeCompare(b.username));
  // Admins ban members; only the owner bans admins; nobody bans the owner or themselves.
  const canBan = (m: ChatMember) => m.id !== me && m.role !== 'owner' && (m.role === 'member' || isOwner);
  return (
    <>
      <input
        type="search"
        className="search"
        placeholder="Search member"
        aria-label="Search member"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="table-scroll">
        <table className="manage-table" data-testid="manage-members">
          <thead>
            <tr>
              <th>Username</th>
              <th>Status</th>
              <th>Role</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((m) => (
              <tr key={m.id} data-testid="manage-member" data-username={m.username}>
                <td className="manage-name">
                  {m.username}
                  {m.id === me && <span className="muted"> (you)</span>}
                </td>
                <td>
                  <span className="manage-status">
                    <span className={`presence-dot ${m.status}`} aria-hidden="true" />
                    {STATUS_LABEL[m.status]}
                  </span>
                </td>
                <td>{ROLE_LABEL[m.role]}</td>
                <td className="manage-actions">
                  {m.role === 'member' && (
                    <button
                      type="button"
                      className="secondary small"
                      disabled={busy}
                      onClick={() => act({ kind: 'make-admin', userId: m.id })}
                    >
                      Make admin
                    </button>
                  )}
                  {m.role === 'admin' && m.id !== me && (
                    <button
                      type="button"
                      className="secondary small"
                      disabled={busy}
                      onClick={() => act({ kind: 'remove-admin', userId: m.id })}
                    >
                      Remove admin
                    </button>
                  )}
                  {canBan(m) && (
                    <button
                      type="button"
                      className="secondary small danger-text"
                      disabled={busy}
                      onClick={() => onBan(m)}
                    >
                      Ban
                    </button>
                  )}
                  {canBan(m) && m.role === 'member' && (
                    <button
                      type="button"
                      className="secondary small danger-text"
                      disabled={busy}
                      onClick={() => onBan(m, 'remove')}
                    >
                      Remove from room
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown.length === 0 && <p className="muted">No members match.</p>}
    </>
  );
}

function AdminsTab({ members, me, busy, act }: TabProps) {
  const admins = members
    .filter((m) => m.role !== 'member')
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.username.localeCompare(b.username));
  return (
    <>
      <ul className="manage-list" data-testid="manage-admins">
        {admins.map((m) => (
          <li key={m.id} data-username={m.username}>
            <span>
              <strong>{m.username}</strong>
              {m.role === 'owner' && <span className="muted"> — owner, cannot lose admin rights</span>}
              {m.id === me && m.role === 'admin' && <span className="muted"> (you)</span>}
            </span>
            {m.role === 'admin' && m.id !== me && (
              <button
                type="button"
                className="secondary small"
                disabled={busy}
                onClick={() => act({ kind: 'remove-admin', userId: m.id })}
              >
                Remove admin
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="muted">Make more admins from the Members tab.</p>
    </>
  );
}

function BansTab({
  chatId,
  onUnban,
  busy,
}: {
  chatId: number;
  onUnban: (userId: number) => void;
  busy: boolean;
}) {
  const bans = useRoomBans(chatId);
  if (bans.isPending) return <p className="muted">Loading…</p>;
  if (bans.isError) {
    return (
      <p className="form-error" role="alert">
        Could not load the ban list.
      </p>
    );
  }
  if (bans.data.bans.length === 0) return <p className="muted">Nobody is banned from this room.</p>;
  return (
    <div className="table-scroll">
      <table className="manage-table" data-testid="manage-bans">
        <thead>
          <tr>
            <th>Username</th>
            <th>Banned by</th>
            <th>Date/time</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {bans.data.bans.map((b) => (
            <tr key={b.user.id} data-testid="manage-ban" data-username={b.user.username}>
              <td className="manage-name">{b.user.username}</td>
              <td>{b.bannedBy?.username ?? 'Deleted user'}</td>
              <td>{formatDate(b.createdAt)}</td>
              <td className="manage-actions">
                <button
                  type="button"
                  className="secondary small"
                  disabled={busy}
                  onClick={() => onUnban(b.user.id)}
                >
                  Unban
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
