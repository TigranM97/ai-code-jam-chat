import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useJoinRoom, useRoomCatalog } from '../chats';
import { errorsFrom } from '../forms';

const SEARCH_DEBOUNCE_MS = 250;

/** §2.4.3: public rooms with description and member count; simple search. */
export function RoomCatalog() {
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(input.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [input]);
  const catalog = useRoomCatalog(q);
  const join = useJoinRoom();
  const navigate = useNavigate();
  const rooms = catalog.data?.rooms ?? [];

  return (
    <section className="page-card catalog" aria-labelledby="catalog-title">
      <header className="catalog-head">
        <h2 id="catalog-title">Public rooms</h2>
        <input
          type="search"
          className="search"
          placeholder="Search rooms…"
          aria-label="Search rooms"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
      </header>
      {catalog.isError && (
        <p className="form-error" role="alert">
          Could not load rooms.
        </p>
      )}
      {catalog.isSuccess && rooms.length === 0 && (
        <p className="muted empty">{q ? `No public rooms match “${q}”.` : 'No public rooms yet.'}</p>
      )}
      <ul className="catalog-list" data-testid="catalog">
        {rooms.map((r) => (
          <li key={r.id} data-testid="catalog-room" data-name={r.name}>
            <div className="catalog-main">
              <div className="catalog-name">
                <span aria-hidden="true">#</span> {r.name}
              </div>
              {r.description && <div className="catalog-desc">{r.description}</div>}
            </div>
            <span className="catalog-count" data-testid="member-count">
              {r.memberCount} {r.memberCount === 1 ? 'member' : 'members'}
            </span>
            {r.joined ? (
              <Link to={`/chats/${r.id}`} className="small-link">
                Open
              </Link>
            ) : (
              <button
                type="button"
                className="small"
                disabled={join.isPending}
                onClick={() => join.mutate(r.id, { onSuccess: (room) => void navigate(`/chats/${room.id}`) })}
              >
                Join
              </button>
            )}
          </li>
        ))}
      </ul>
      {join.error && (
        <p className="form-error" role="alert">
          {errorsFrom(join.error).form}
        </p>
      )}
      {catalog.data?.hasMore && <p className="muted">More rooms match — refine your search.</p>}
    </section>
  );
}
