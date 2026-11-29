import { useRef, useState, type FormEvent } from 'react';
import { changePasswordSchema } from '@chat/shared';
import { useChangePassword, useCurrentUser } from '../auth';
import { errorsFrom, Field, validate, type Fields } from '../forms';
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

/** Account settings: who you are, password change (and account deletion, 3.6). */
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
    </section>
  );
}
