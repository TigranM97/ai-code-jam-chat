import { Link, useNavigate } from 'react-router';
import type { ChatSummary } from '@chat/shared';
import { useAnswerInvitation, useInvitations } from '../chats';
import { errorsFrom } from '../forms';

/** Pending invitations (accept / decline) and the private rooms the user is in (§2.4.4). */
export function PrivateRooms({ chats }: { chats: ChatSummary[] }) {
  const invitations = useInvitations();
  const answer = useAnswerInvitation();
  const navigate = useNavigate();
  const pending = invitations.data?.invitations ?? [];
  const mine = chats.filter((c) => c.type === 'room' && c.visibility === 'private');

  return (
    <section className="page-card catalog" aria-labelledby="private-title">
      <header className="catalog-head">
        <h2 id="private-title">Private rooms</h2>
      </header>

      <h3 className="section-title">Invitations</h3>
      {invitations.isError && (
        <p className="form-error" role="alert">
          Could not load invitations.
        </p>
      )}
      {invitations.isSuccess && pending.length === 0 && <p className="muted">No pending invitations.</p>}
      <ul className="catalog-list" data-testid="invitations">
        {pending.map((inv) => (
          <li key={inv.id} data-testid="invitation" data-room={inv.room.name}>
            <div className="catalog-main">
              <div className="catalog-name">
                <span aria-hidden="true">#</span> {inv.room.name}
              </div>
              <div className="catalog-desc">
                Invited by {inv.inviter?.username ?? 'a deleted user'}
                {inv.room.description && ` · ${inv.room.description}`}
              </div>
            </div>
            <button
              type="button"
              className="small"
              disabled={answer.isPending}
              onClick={() =>
                answer.mutate(
                  { id: inv.id, accept: true },
                  { onSuccess: () => void navigate(`/chats/${inv.room.id}`) },
                )
              }
            >
              Accept
            </button>
            <button
              type="button"
              className="secondary small"
              disabled={answer.isPending}
              onClick={() => answer.mutate({ id: inv.id, accept: false })}
            >
              Decline
            </button>
          </li>
        ))}
      </ul>
      {answer.error && (
        <p className="form-error" role="alert">
          {errorsFrom(answer.error).form}
        </p>
      )}

      <h3 className="section-title">Your private rooms</h3>
      {mine.length === 0 && <p className="muted">You are not in any private room.</p>}
      <ul className="catalog-list">
        {mine.map((c) => (
          <li key={c.id}>
            <div className="catalog-main">
              <div className="catalog-name">
                <span aria-hidden="true">#</span> {c.name}
              </div>
              {c.description && <div className="catalog-desc">{c.description}</div>}
            </div>
            <Link to={`/chats/${c.id}`} className="small-link">
              Open
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
