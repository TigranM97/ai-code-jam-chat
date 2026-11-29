import { useRef, useState, type FormEvent } from 'react';
import { changePasswordSchema, deleteAccountSchema } from '@chat/shared';
import { useChangePassword, useCurrentUser, useDeleteAccount } from '../auth';
import { useChats } from '../chats';
import { errorsFrom, Field, validate, type Fields } from '../forms';
import { Modal } from '../Modal';
import { PasswordRules } from './AuthPages';

function ChangePasswordForm() {
  const change = useChangePassword();
  const form = useRef<HTMLFormElement>(null);
  const [local, setLocal] = useState<Fields | null>(null);
  const [password, setPassword] = useState('');
  const server = errorsFrom(change.error);
  const fields = local ?? server.fields;
  const signedOut = change.data?.signedOutSessions ?? 0;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const values = {
      currentPassword: String(fd.get('currentPassword') ?? ''),
      newPassword: String(fd.get('newPassword') ?? ''),
    };
    const errs = validate(changePasswordSchema, values) ?? {};
    if (values.newPassword !== fd.get('confirmPassword')) errs.confirmPassword = 'Passwords do not match';
    const hasErrors = Object.keys(errs).length > 0;
    setLocal(hasErrors ? errs : null);
    if (hasErrors) return;
    change.mutate(values, {
      onSuccess: () => {
        form.current?.reset();
        setPassword('');
      },
    });
  }

  return (
    <form ref={form} className="account-form" onSubmit={onSubmit} noValidate aria-labelledby="password-title">
      <h3 id="password-title" className="section-title">
        Change password
      </h3>
      <Field
        label="Current password"
        name="currentPassword"
        type="password"
        autoComplete="current-password"
        error={fields.currentPassword}
      />
      <Field
        label="New password"
        name="newPassword"
        type="password"
        autoComplete="new-password"
        error={fields.newPassword}
        onChange={setPassword}
        hint={<PasswordRules password={password} />}
      />
      <Field
        label="Confirm new password"
        name="confirmPassword"
        type="password"
        autoComplete="new-password"
        error={fields.confirmPassword}
      />
      {!local && server.form && (
        <div className="form-error" role="alert">
          {server.form}
        </div>
      )}
      {change.isSuccess && !local && (
        <div className="form-success" role="status">
          Password changed.
          {signedOut > 0 && ` ${signedOut} other session${signedOut === 1 ? ' was' : 's were'} signed out.`}
        </div>
      )}
      <div>
        <button type="submit" disabled={change.isPending}>
          Change password
        </button>
      </div>
      <p className="muted">Changing the password signs you out everywhere except this browser.</p>
    </form>
  );
}

/** Password-confirmed "Delete account" (§2.1.5); lists the rooms that will go with it. */
function DeleteAccountDialog({ ownedRooms, onClose }: { ownedRooms: string[]; onClose: () => void }) {
  const remove = useDeleteAccount();
  const [local, setLocal] = useState<Fields | null>(null);
  const server = errorsFrom(remove.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = { password: String(new FormData(e.currentTarget).get('password') ?? '') };
    const errs = validate(deleteAccountSchema, values);
    setLocal(errs);
    if (!errs) remove.mutate(values);
  }

  return (
    <Modal title="Delete account?" onClose={onClose}>
      <form className="modal-form" onSubmit={onSubmit} noValidate>
        <p className="modal-text">This can’t be undone.</p>
        {ownedRooms.length > 0 ? (
          <div className="modal-text">
            These rooms you own will be deleted with all their messages and files:
            <ul className="owned-rooms" data-testid="owned-rooms">
              {ownedRooms.map((name) => (
                <li key={name}>#{name}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="modal-text">You don’t own any rooms.</p>
        )}
        <p className="modal-text">
          You will leave every other room. Your messages there stay, shown as “Deleted user”.
        </p>
        <Field
          label="Your password"
          name="password"
          type="password"
          autoComplete="current-password"
          error={fields.password}
        />
        {!local && server.form && (
          <div className="form-error" role="alert">
            {server.form}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="danger" disabled={remove.isPending}>
            Delete my account
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteAccountSection() {
  const chats = useChats().data?.chats ?? [];
  const ownedRooms = chats.filter((c) => c.type === 'room' && c.role === 'owner').map((c) => c.name ?? '');
  const [open, setOpen] = useState(false);
  return (
    <section className="account-danger" aria-labelledby="delete-title">
      <h3 id="delete-title" className="section-title">
        Delete account
      </h3>
      <p className="muted">
        Removes your account and the rooms you own, with their messages and files. You leave all other rooms.
      </p>
      <div>
        <button type="button" className="danger" onClick={() => setOpen(true)}>
          Delete account…
        </button>
      </div>
      {open && <DeleteAccountDialog ownedRooms={ownedRooms} onClose={() => setOpen(false)} />}
    </section>
  );
}

/** Account settings: who you are, password change, account deletion. */
export function Account() {
  const user = useCurrentUser();
  return (
    <section className="page-card catalog" aria-labelledby="account-title">
      <header className="catalog-head">
        <h2 id="account-title">Account</h2>
      </header>
      <dl className="account-who">
        <dt>Username</dt>
        <dd>{user?.username}</dd>
        <dt>Email</dt>
        <dd>{user?.email}</dd>
      </dl>
      <ChangePasswordForm />
      <DeleteAccountSection />
    </section>
  );
}
