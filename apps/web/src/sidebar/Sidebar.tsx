import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router';
import { unreadLabel, type ChatSummary, type PresenceStatus } from '@chat/shared';
import { useOpenDm } from '../chats';
import { STATUS_LABEL } from '../contacts/Contacts';
import { useFriends } from '../friends';
import { CreateRoomDialog } from '../rooms/RoomDialogs';
import { errorText, toast } from '../toast';

/** Unread-message count next to a room or contact (§2.7); nothing when there are none. */
export function UnreadBadge({ count, testId = 'unread' }: { count: number; testId?: string }) {
  if (count <= 0) return null;
  return (
    <span className="badge unread-badge" data-testid={testId} aria-label={`${unreadLabel(count)} unread`}>
      {unreadLabel(count)}
    </span>
  );
}

type SectionKey = 'public' | 'private' | 'contacts';
const STORAGE_KEY = 'sidebar:collapsed';

function readCollapsed(): Set<SectionKey> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(raw) ? (raw as SectionKey[]) : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(s: Set<SectionKey>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...s]));
  } catch {
    /* storage unavailable: the state just isn't remembered */
  }
}

interface ContactEntry {
  key: string;
  name: string;
  /** Friend's id (null for a former contact whose DM is still listed). */
  friendId: number | null;
  status: PresenceStatus | null;
  chat: ChatSummary | undefined;
}

/**
 * Every friend (a DM opens on first click) plus DMs with people who are no longer friends, which
 * stay readable but frozen (§2.3.5).
 */
function useContactEntries(chats: ChatSummary[]): ContactEntry[] {
  const friends = useFriends().data?.friends ?? [];
  const dms = chats.filter((c) => c.type === 'dm');
  const dmByPeer = new Map(dms.flatMap((c) => (c.dm?.peer ? [[c.dm.peer.id, c] as const] : [])));
  const friendIds = new Set(friends.map((f) => f.id));
  return [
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
}

function Section(props: {
  id: SectionKey;
  title: string;
  count: number;
  unread: number;
  open: boolean;
  onToggle: () => void;
  extra?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <section className="side-section" data-section={props.id}>
      <div className="side-section-head">
        <button
          type="button"
          className="side-section-toggle"
          aria-expanded={props.open}
          aria-controls={bodyId}
          onClick={props.onToggle}
        >
          <span className="chevron" aria-hidden="true">
            ▸
          </span>
          {props.title}
          <span className="side-section-count">{props.count}</span>
          {/* Collapsed: the section's total unread, so nothing is missed (§4.4). */}
          {!props.open && <UnreadBadge count={props.unread} testId="section-unread" />}
        </button>
        {props.extra}
      </div>
      {props.open && <div id={bodyId}>{props.children}</div>}
    </section>
  );
}

/**
 * Right sidebar (§4.1.1): search, then accordion sections Public rooms / Private rooms / Contacts.
 * Entering a room compacts the list: the other room group collapses unless it has unread
 * messages. A section expands again by itself when a chat is added to it (joined, invited, new
 * DM). The user can toggle sections; the state is remembered per browser.
 */
export function Sidebar({ chats, current }: { chats: ChatSummary[]; current: ChatSummary | undefined }) {
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const open = useOpenDm();
  const contacts = useContactEntries(chats);
  const rooms = chats.filter((c) => c.type === 'room');
  const byKey: Record<'public' | 'private', ChatSummary[]> = {
    public: rooms.filter((c) => c.visibility === 'public'),
    private: rooms.filter((c) => c.visibility === 'private'),
  };
  const unreadIn = (list: (ChatSummary | undefined)[]) =>
    list.reduce((n, c) => n + (c && c.id !== current?.id ? c.unread : 0), 0);
  const unread: Record<SectionKey, number> = {
    public: unreadIn(byKey.public),
    private: unreadIn(byKey.private),
    contacts: unreadIn(contacts.map((e) => e.chat)),
  };

  const update = useCallback(
    (fn: (s: Set<SectionKey>) => void) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        fn(next);
        saveCollapsed(next);
        return next;
      }),
    [],
  );
  const toggle = (key: SectionKey) => update((s) => (s.has(key) ? s.delete(key) : s.add(key)));

  // Entering a room compacts the list (§4.1.1).
  const unreadRef = useRef(unread);
  unreadRef.current = unread;
  const enteredRoom = current?.type === 'room' ? current : null;
  const enteredId = enteredRoom?.id ?? null;
  const enteredGroup = enteredRoom?.visibility ?? null;
  useEffect(() => {
    if (enteredId === null || enteredGroup === null) return;
    const other = enteredGroup === 'public' ? 'private' : 'public';
    update((s) => {
      s.delete(enteredGroup);
      if (unreadRef.current[other] === 0) s.add(other);
    });
  }, [enteredId, enteredGroup, update]);

  // A chat newly added to a section opens that section.
  const seen = useRef<Record<SectionKey, Set<string>> | null>(null);
  const idsBySection: Record<SectionKey, string[]> = {
    public: byKey.public.map((c) => String(c.id)),
    private: byKey.private.map((c) => String(c.id)),
    contacts: contacts.map((e) => e.key),
  };
  const idsKey = JSON.stringify(idsBySection);
  useEffect(() => {
    const ids = JSON.parse(idsKey) as Record<SectionKey, string[]>;
    const prev = seen.current;
    seen.current = {
      public: new Set(ids.public),
      private: new Set(ids.private),
      contacts: new Set(ids.contacts),
    };
    if (!prev) return;
    const grown = (Object.keys(ids) as SectionKey[]).filter((k) => ids[k].some((id) => !prev[k].has(id)));
    if (grown.length > 0) update((s) => grown.forEach((k) => s.delete(k)));
  }, [idsKey, update]);

  const q = query.trim().toLowerCase();
  const matches = (name: string | null | undefined) => !q || (name ?? '').toLowerCase().includes(q);
  // While searching every section is open, so matches are never hidden.
  const isOpen = (key: SectionKey) => q !== '' || !collapsed.has(key);

  const roomSection = (key: 'public' | 'private', title: string) => {
    const all = byKey[key];
    if (all.length === 0) return null;
    const shown = all.filter((c) => matches(c.name));
    if (q && shown.length === 0) return null;
    return (
      <Section
        id={key}
        title={title}
        count={q ? shown.length : all.length}
        unread={unread[key]}
        open={isOpen(key)}
        onToggle={() => toggle(key)}
      >
        <ul className="room-list" data-testid={`rooms-${key}`}>
          {shown.map((c) => (
            <li key={c.id}>
              <NavLink to={`/chats/${c.id}`} data-testid="room-link" data-room={c.name}>
                {({ isActive }) => (
                  <>
                    <span className="room-name">
                      <span aria-hidden="true">#</span> {c.name}
                    </span>
                    {!isActive && <UnreadBadge count={c.unread} />}
                  </>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
      </Section>
    );
  };

  const shownContacts = contacts.filter((e) => matches(e.name));
  const contactBody = (e: ContactEntry, isActive: boolean) => (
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

  const publicSection = roomSection('public', 'Public rooms');
  const privateSection = roomSection('private', 'Private rooms');
  const nothingFound = q !== '' && !publicSection && !privateSection && shownContacts.length === 0;

  return (
    <nav className="side-panel sidebar" aria-label="Rooms and contacts">
      <div className="sidebar-search">
        <input
          type="search"
          className="search"
          placeholder="Search…"
          aria-label="Find a room or contact"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
        />
      </div>
      <div className="sidebar-scroll">
        {rooms.length === 0 && !q && <p className="muted side-empty">You are not in any room yet.</p>}
        {publicSection}
        {privateSection}
        {(!q || shownContacts.length > 0) && (
          <Section
            id="contacts"
            title="Contacts"
            count={q ? shownContacts.length : contacts.length}
            unread={unread.contacts}
            open={isOpen('contacts')}
            onToggle={() => toggle('contacts')}
            extra={
              <Link to="/contacts" className="small-link">
                Manage
              </Link>
            }
          >
            {contacts.length === 0 && <p className="muted side-empty">Add friends to message them.</p>}
            <ul className="room-list contact-list" data-testid="contacts">
              {shownContacts.map((e) => (
                <li key={e.key} data-testid="contact" data-username={e.name}>
                  {e.chat ? (
                    <NavLink to={`/chats/${e.chat.id}`}>{({ isActive }) => contactBody(e, isActive)}</NavLink>
                  ) : (
                    <button
                      type="button"
                      disabled={open.isPending}
                      onClick={() =>
                        e.friendId !== null &&
                        open.mutate(e.friendId, {
                          onError: (err) =>
                            toast.error(errorText(err, `Could not open the chat with ${e.name}.`)),
                        })
                      }
                    >
                      {contactBody(e, false)}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </Section>
        )}
        {nothingFound && <p className="muted side-empty">Nothing matches “{query.trim()}”.</p>}
      </div>
      <div className="sidebar-actions">
        <button type="button" className="secondary small" onClick={() => setCreating(true)}>
          + Create room
        </button>
        <Link to="/rooms" className="small-link">
          Browse rooms
        </Link>
      </div>
      {creating && <CreateRoomDialog onClose={() => setCreating(false)} />}
    </nav>
  );
}
