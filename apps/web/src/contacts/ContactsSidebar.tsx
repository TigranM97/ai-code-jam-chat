import { Link, NavLink } from 'react-router';
import type { ChatSummary, PresenceStatus } from '@chat/shared';
import { useOpenDm } from '../chats';
import { errorsFrom } from '../forms';
import { useFriends } from '../friends';
import { UnreadBadge } from '../rooms/RoomSidebar';
import { STATUS_LABEL } from './Contacts';

interface Entry {
  key: string;
  name: string;
  /** Friend's id (null for a former contact whose DM is still listed). */
  friendId: number | null;
  status: PresenceStatus | null;
  chat: ChatSummary | undefined;
}

/**
 * Personal dialogs in the sidebar: every friend (opening a DM on first click) plus DMs with
 * people who are no longer friends, which stay readable but frozen (§2.3.5).
 */
export function ContactsSidebar({ chats }: { chats: ChatSummary[] }) {
  const friends = useFriends().data?.friends ?? [];
  const open = useOpenDm();
  const dms = chats.filter((c) => c.type === 'dm');
  const dmByPeer = new Map(dms.flatMap((c) => (c.dm?.peer ? [[c.dm.peer.id, c] as const] : [])));
  const friendIds = new Set(friends.map((f) => f.id));

  const entries: Entry[] = [
    ...friends.map((f) => ({
      key: `u${f.id}`,
      name: f.username,
      friendId: f.id,
      status: f.status,
      chat: dmByPeer.get(f.id),
    })),
    ...dms
      .filter((c) => !c.dm?.peer || !friendIds.has(c.dm.peer.id))
      .map((c) => ({
        key: `c${c.id}`,
        name: c.dm?.peer?.username ?? 'Deleted user',
        friendId: null,
        status: null,
        chat: c,
      })),
  ];

  return (
    <nav className="side-panel contacts-panel" aria-label="Contacts">
      <div className="side-panel-head">
        <h3>Contacts</h3>
        <Link to="/contacts" className="small-link">
          Manage
        </Link>
      </div>
      {entries.length === 0 && <p className="muted side-empty">Add friends to message them.</p>}
      <ul className="room-list contact-list" data-testid="contacts">
        {entries.map((e) => {
          const body = (isActive: boolean) => (
            <>
              {e.status ? (
                <span
                  className={`presence-dot ${e.status}`}
                  role="img"
                  aria-label={STATUS_LABEL[e.status]}
                  title={STATUS_LABEL[e.status]}
                />
              ) : (
                <span className="presence-dot gone" aria-hidden="true" />
              )}
              <span className="contact-name">{e.name}</span>
              {e.chat?.dm?.frozen && <span className="tag">read-only</span>}
              {e.chat && !isActive && <UnreadBadge count={e.chat.unread} />}
            </>
          );
          return (
            <li key={e.key} data-testid="contact" data-username={e.name}>
              {e.chat ? (
                <NavLink to={`/chats/${e.chat.id}`}>{({ isActive }) => body(isActive)}</NavLink>
              ) : (
                <button
                  type="button"
                  disabled={open.isPending}
                  onClick={() => e.friendId !== null && open.mutate(e.friendId)}
                >
                  {body(false)}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {open.error && (
        <p className="form-error side-empty" role="alert">
          {errorsFrom(open.error).form}
        </p>
      )}
    </nav>
  );
}
