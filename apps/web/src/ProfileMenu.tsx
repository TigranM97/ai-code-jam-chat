import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useCurrentUser } from './auth';
import { ThemePicker } from './theme';

/** "Profile ▼" in the top menu: who is signed in, theme, links to account pages. */
export function ProfileMenu() {
  const user = useCurrentUser();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="profile-menu" ref={root}>
      <button
        type="button"
        className="user-chip"
        aria-label={`Profile: ${user?.username ?? ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="avatar" aria-hidden="true">
          {user?.username.slice(0, 1)}
        </span>
        <span data-testid="current-user">{user?.username}</span>
        <span className="caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="profile-popover" id={menuId} role="group" aria-label="Profile">
          <div className="profile-who">
            <strong>{user?.username}</strong>
            <span className="muted">{user?.email}</span>
          </div>
          <div className="profile-section">
            <span className="profile-label">Theme</span>
            <ThemePicker />
          </div>
          <Link to="/account" className="profile-item" onClick={() => setOpen(false)}>
            Account &amp; password
          </Link>
          <Link to="/sessions" className="profile-item" onClick={() => setOpen(false)}>
            Active sessions
          </Link>
          {user?.isAdmin && (
            <Link to="/admin/xmpp" className="profile-item" onClick={() => setOpen(false)}>
              XMPP admin
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
