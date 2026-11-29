import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  loginSchema,
  PASSWORD_RESET_TTL_MINUTES,
  PASSWORD_RULES,
  passwordResetRequestSchema,
  passwordResetSchema,
  registerSchema,
} from '@chat/shared';
import {
  peekLoginNotice,
  setLoginNotice,
  useLogin,
  useRegister,
  useRequestPasswordReset,
  useResetPassword,
} from '../auth';
import { errorsFrom, Field, validate, type Fields } from '../forms';
import { BrandMark, ThemeToggle } from '../theme';

function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <main className="auth-page">
      <ThemeToggle className="theme-corner" />
      <div className="auth-card">
        <BrandMark />
        <h1>{title}</h1>
        <p className="auth-sub">{subtitle}</p>
        {children}
      </div>
    </main>
  );
}

/** Live checklist of the password policy. */
export function PasswordRules({ password }: { password: string }) {
  return (
    <ul className="password-rules" aria-label="Password requirements">
      {PASSWORD_RULES.map((rule) => {
        const ok = rule.test(password);
        return (
          <li key={rule.id} className={ok ? 'ok' : undefined} data-rule={rule.id}>
            <span aria-hidden="true">{ok ? '✓' : '•'}</span> {rule.label}
            <span className="visually-hidden">{ok ? ' (met)' : ' (not met)'}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Router state for /login, e.g. after a password reset. */
export interface LoginNoticeState {
  notice?: string;
}

export function LoginPage() {
  const login = useLogin();
  const [local, setLocal] = useState<Fields | null>(null);
  const server = errorsFrom(login.error);
  const fields = local ?? server.fields;
  const stateNotice = (useLocation().state as LoginNoticeState | null)?.notice;
  const [flash] = useState(peekLoginNotice);
  useEffect(() => setLoginNotice(null), []);
  const notice = stateNotice ?? flash;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const values = {
      email: String(fd.get('email') ?? ''),
      password: String(fd.get('password') ?? ''),
      keepSignedIn: fd.get('keepSignedIn') === 'on',
    };
    const errs = validate(loginSchema, values);
    setLocal(errs);
    if (!errs) login.mutate(values);
  }

  return (
    <AuthCard title="Sign in" subtitle="Welcome back! Sign in to continue chatting.">
      {notice && (
        <div className="form-success" role="status">
          {notice}
        </div>
      )}
      <form onSubmit={onSubmit} noValidate>
        <Field label="Email" name="email" type="email" autoComplete="email" error={fields.email} />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          error={fields.password}
        />
        <label className="checkbox">
          <input type="checkbox" name="keepSignedIn" /> Keep me signed in
        </label>
        {!local && server.form && (
          <div className="form-error" role="alert">
            {server.form}
          </div>
        )}
        <button type="submit" disabled={login.isPending}>
          Sign in
        </button>
      </form>
      <p className="auth-alt">
        <Link to="/forgot-password">Forgot password?</Link>
      </p>
      <p className="auth-alt">
        No account? <Link to="/register">Register</Link>
      </p>
    </AuthCard>
  );
}

export function ForgotPasswordPage() {
  const request = useRequestPasswordReset();
  const [local, setLocal] = useState<Fields | null>(null);
  const server = errorsFrom(request.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = { email: String(new FormData(e.currentTarget).get('email') ?? '') };
    const errs = validate(passwordResetRequestSchema, values);
    setLocal(errs);
    if (!errs) request.mutate(values);
  }

  return (
    <AuthCard title="Forgot password" subtitle="Enter your email to reset your password.">
      {request.isSuccess ? (
        <div className="form-success" role="status">
          If an account with that email exists, we’ve sent a link to reset the password. It works for{' '}
          {PASSWORD_RESET_TTL_MINUTES} minutes. Check your inbox.
        </div>
      ) : (
        <form onSubmit={onSubmit} noValidate>
          <Field label="Email" name="email" type="email" autoComplete="email" error={fields.email} />
          {!local && server.form && (
            <div className="form-error" role="alert">
              {server.form}
            </div>
          )}
          <button type="submit" disabled={request.isPending}>
            Send reset link
          </button>
        </form>
      )}
      <p className="auth-alt">
        Remembered it? <Link to="/login">Sign in</Link>
      </p>
    </AuthCard>
  );
}

/** Target of the emailed link: `/reset-password#token=…` (the fragment never reaches the server). */
export function ResetPasswordPage() {
  const reset = useResetPassword();
  const navigate = useNavigate();
  const token = new URLSearchParams(useLocation().hash.slice(1)).get('token') ?? '';
  const [local, setLocal] = useState<Fields | null>(null);
  const [password, setPassword] = useState('');
  const server = errorsFrom(reset.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const values = { token, password: String(fd.get('password') ?? '') };
    const errs = validate(passwordResetSchema, values) ?? {};
    if (values.password !== fd.get('confirm')) errs.confirm = 'Passwords do not match';
    const hasErrors = Object.keys(errs).length > 0;
    setLocal(hasErrors ? errs : null);
    if (hasErrors) return;
    reset.mutate(values, {
      onSuccess: () => {
        const state: LoginNoticeState = {
          notice: 'Your password has been changed. Sign in with the new password.',
        };
        void navigate('/login', { replace: true, state });
      },
    });
  }

  if (!token) {
    return (
      <AuthCard title="Reset password" subtitle="Choose a new password for your account.">
        <div className="form-error" role="alert">
          This reset link is incomplete. Open the link from the email again, or request a new one.
        </div>
        <p className="auth-alt">
          <Link to="/forgot-password">Request a new link</Link>
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Reset password" subtitle="Choose a new password for your account.">
      <form onSubmit={onSubmit} noValidate>
        <Field
          label="New password"
          name="password"
          type="password"
          autoComplete="new-password"
          error={fields.password}
          onChange={setPassword}
          hint={<PasswordRules password={password} />}
        />
        <Field
          label="Confirm new password"
          name="confirm"
          type="password"
          autoComplete="new-password"
          error={fields.confirm}
        />
        {!local && (server.form ?? fields.token) && (
          <div className="form-error" role="alert">
            {server.form ?? fields.token}
          </div>
        )}
        <button type="submit" disabled={reset.isPending}>
          Set new password
        </button>
      </form>
      <p className="auth-alt">
        <Link to="/forgot-password">Request a new link</Link> · <Link to="/login">Sign in</Link>
      </p>
    </AuthCard>
  );
}

export function RegisterPage() {
  const register = useRegister();
  const [local, setLocal] = useState<Fields | null>(null);
  const [password, setPassword] = useState('');
  const server = errorsFrom(register.error);
  const fields = local ?? server.fields;

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const values = {
      email: String(fd.get('email') ?? ''),
      username: String(fd.get('username') ?? ''),
      password: String(fd.get('password') ?? ''),
    };
    const errs = validate(registerSchema, values) ?? {};
    if (values.password !== fd.get('confirm')) errs.confirm = 'Passwords do not match';
    const hasErrors = Object.keys(errs).length > 0;
    setLocal(hasErrors ? errs : null);
    if (!hasErrors) register.mutate(values);
  }

  return (
    <AuthCard title="Register" subtitle="Create an account to join rooms and chat with friends.">
      <form onSubmit={onSubmit} noValidate>
        <Field label="Email" name="email" type="email" autoComplete="email" error={fields.email} />
        <Field label="Username" name="username" autoComplete="username" error={fields.username} />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          error={fields.password}
          onChange={setPassword}
          hint={<PasswordRules password={password} />}
        />
        <Field
          label="Confirm password"
          name="confirm"
          type="password"
          autoComplete="new-password"
          error={fields.confirm}
        />
        {!local && server.form && (
          <div className="form-error" role="alert">
            {server.form}
          </div>
        )}
        <button type="submit" disabled={register.isPending}>
          Create account
        </button>
      </form>
      <p className="auth-alt">
        Already registered? <Link to="/login">Sign in</Link>
      </p>
    </AuthCard>
  );
}
