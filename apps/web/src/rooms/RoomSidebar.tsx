import { useState } from 'react';
import { Link, NavLink } from 'react-router';
import type { ChatSummary } from '@chat/shared';
import { CreateRoomDialog } from './RoomDialogs';

/** Rooms the user belongs to, grouped public / private, plus "Create room". */
export function RoomSidebar({ chats }: { chats: ChatSummary[] }) {
  const [creating, setCreating] = useState(false);
  const rooms = chats.filter((c) => c.type === 'room');
  const groups = [
    { title: 'Public rooms', items: rooms.filter((c) => c.visibility === 'public') },
    { title: 'Private rooms', items: rooms.filter((c) => c.visibility === 'private') },
  ];

  return (
    <nav className="side-panel rooms-panel" aria-label="Rooms">
      <div className="side-panel-head">
        <h3>Rooms</h3>
        <Link to="/rooms" className="small-link">
          Browse
        </Link>
      </div>
      {groups.map(
        (g) =>
          g.items.length > 0 && (
            <section key={g.title} className="room-group">
              <h4>{g.title}</h4>
              <ul className="room-list" data-testid={`rooms-${g.title.split(' ')[0]!.toLowerCase()}`}>
                {g.items.map((c) => (
                  <li key={c.id}>
                    <NavLink to={`/chats/${c.id}`} data-testid="room-link">
                      <span aria-hidden="true">#</span> {c.name}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      <button type="button" className="secondary create-room" onClick={() => setCreating(true)}>
        + Create room
      </button>
      {creating && <CreateRoomDialog onClose={() => setCreating(false)} />}
    </nav>
  );
}
