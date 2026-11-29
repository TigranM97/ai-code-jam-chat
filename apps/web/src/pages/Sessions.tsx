import { useState } from 'react';
import { describeUserAgent, type SessionDto } from '@chat/shared';
import { errorsFrom } from '../forms';
import { Modal } from '../Modal';
import { useRevokeSessions, useSessions } from '../sessions';

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Confirmation for signing out sessions that include this browser. */
function SignOutHereDialog({ ids, others, onClose }: { ids: number[]; others: number; onClose: () => void }) {
  const revoke = useRevokeSessions();
  return (
    <Modal title="Sign out this browser?" onClose={onClose}>
      <div className="modal-form">
        <p className="modal-text">
          You will be signed out here
          {others > 0 && ` and on ${others} other session${others === 1 ? '' : 's'}`}.
        </p>
        {revoke.error && (
          <div className="form-error" role="alert">
            {errorsFrom(revoke.error).form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="danger"
            disabled={revoke.isPending}
            onClick={() => revoke.mutate(ids)}
          >
            Sign out
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Active sessions (§2.2.4): browser/IP of each, the current one marked; sign out selected ones. */
export function Sessions() {
  const query = useSessions();
  const revoke = useRevokeSessions();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [confirming, setConfirming] = useState<number[] | null>(null);
  const sessions = query.data?.sessions ?? [];
  const current = sessions.find((s) => s.current);
  const others = sessions.filter((s) => !s.current);
  // Drop selections of sessions that have gone away (revoked elsewhere, expired).
  const chosen = sessions.filter((s) => selected.has(s.id));

  function toggle(id: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function signOut(ids: number[]) {
    if (current && ids.includes(current.id)) {
      setConfirming(ids);
      return;
    }
    revoke.mutate(ids, { onSuccess: () => setSelected(new Set()) });
  }

  function row(s: SessionDto) {
    const label = describeUserAgent(s.userAgent);
    return (
      <li key={s.id} data-testid="session" data-current={s.current || undefined}>
        <input
          type="checkbox"
          aria-label={`Select ${label}${s.current ? ' (this browser)' : ''}`}
          checked={selected.has(s.id)}
          onChange={() => toggle(s.id)}
        />
        <div className="catalog-main">
          <div className="catalog-name">
            {label}
            {s.current && <span className="tag current-session">This browser</span>}
          </div>
          <div className="catalog-desc" title={s.userAgent ?? undefined}>
            IP {s.ip ?? 'unknown'} · signed in {formatTime(s.createdAt)} · last active{' '}
            {formatTime(s.lastSeenAt)}
            {s.persistent ? ' · kept signed in' : ' · until the browser closes'}
          </div>
        </div>
        <button
          type="button"
          className="secondary small"
          disabled={revoke.isPending}
          onClick={() => signOut([s.id])}
        >
          Sign out
        </button>
      </li>
    );
  }

  return (
    <section className="page-card catalog" aria-labelledby="sessions-title">
      <header className="catalog-head">
        <h2 id="sessions-title">Active sessions</h2>
        <div className="sessions-actions">
          <button
            type="button"
            className="danger small"
            disabled={chosen.length === 0 || revoke.isPending}
            onClick={() => signOut(chosen.map((s) => s.id))}
          >
            Sign out selected{chosen.length > 0 && ` (${chosen.length})`}
          </button>
          <button
            type="button"
            className="secondary small"
            disabled={others.length === 0 || revoke.isPending}
            onClick={() => signOut(others.map((s) => s.id))}
          >
            Sign out all other sessions
          </button>
        </div>
      </header>
      <p className="muted">
        Browsers and devices signed in to your account. Signing a session out ends it at once, including its
        open tabs.
      </p>

      {query.isError && (
        <p className="form-error" role="alert">
          Could not load sessions.
        </p>
      )}
      {revoke.error && !confirming && (
        <p className="form-error" role="alert">
          {errorsFrom(revoke.error).form}
        </p>
      )}

      <ul className="catalog-list" data-testid="sessions">
        {current && row(current)}
        {others.map(row)}
      </ul>
      {query.isSuccess && others.length === 0 && <p className="muted">No other active sessions.</p>}

      {confirming && (
        <SignOutHereDialog
          ids={confirming}
          others={confirming.length - 1}
          onClose={() => setConfirming(null)}
        />
      )}
    </section>
  );
}
