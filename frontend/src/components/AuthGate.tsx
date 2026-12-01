import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, LOGIN_REQUIRED } from '../api';

type AuthState = 'loading' | 'setup' | 'login' | 'in';

/**
 * Shows the app only when logged in. If the session ends while the app is open, the app is hidden rather than
 * closed, so unsaved text is still there after logging in again. Logging out closes it.
 */
export function AuthGate({ children }: { children: (logout: () => Promise<void>) => ReactNode }) {
  const [state, setState] = useState<AuthState>('loading');
  const [keepApp, setKeepApp] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const check = useCallback(async () => {
    try {
      const s = await api<{ passwordSet: boolean; loggedIn: boolean }>('GET', '/auth/status');
      setState(s.loggedIn ? 'in' : s.passwordSet ? 'login' : 'setup');
      if (s.loggedIn) setKeepApp(true);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void check();
    const onLoginRequired = () => void check();
    window.addEventListener(LOGIN_REQUIRED, onLoginRequired);
    return () => window.removeEventListener(LOGIN_REQUIRED, onLoginRequired);
  }, [check]);

  async function logout() {
    await api('POST', '/auth/logout');
    setKeepApp(false);
    setState('login');
  }

  return (
    <>
      {state === 'loading' &&
        (err ? (
          <div className="login">
            <div className="error">Can't reach the app: {err}</div>
            <button onClick={() => void check()}>Try again</button>
          </div>
        ) : (
          <div className="login muted">Loading…</div>
        ))}
      {(state === 'setup' || state === 'login') && <LoginForm key={state} setup={state === 'setup'} onDone={check} />}
      {(state === 'in' || keepApp) && <div hidden={state !== 'in'}>{children(logout)}</div>}
    </>
  );
}

function LoginForm({ setup, onDone }: { setup: boolean; onDone: () => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (setup && password !== repeat) {
      setErr("The passwords don't match");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await api('POST', setup ? '/auth/setup' : '/auth/login', { password });
      await onDone();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form login" onSubmit={submit}>
      <h1>{setup ? 'Create a password' : 'Log in'}</h1>
      <span className="muted small">
        {setup
          ? 'This protects your job search data in this app. Use at least 12 characters, and don’t reuse a password from another site.'
          : 'Forgot your password? The README explains how to reset it without losing your data.'}
      </span>
      <label>
        Password
        <input
          type="password"
          required
          autoFocus
          minLength={setup ? 12 : undefined}
          maxLength={200}
          autoComplete={setup ? 'new-password' : 'current-password'}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {setup && (
        <label>
          Repeat password
          <input
            type="password"
            required
            maxLength={200}
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
          />
        </label>
      )}
      {err && <div className="error">{err}</div>}
      <button className="primary" disabled={busy}>
        {busy ? 'Please wait…' : setup ? 'Create password' : 'Log in'}
      </button>
    </form>
  );
}

/** Password change form for the Settings tab. */
export function ChangePassword() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (next !== repeat) {
      setMsg({ ok: false, text: "The new passwords don't match" });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      await api('POST', '/auth/password', { currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setRepeat('');
      setMsg({ ok: true, text: 'Password changed. All other browsers have been logged out.' });
    } catch (e2) {
      setMsg({ ok: false, text: (e2 as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, value: string, onChange: (v: string) => void, isNew: boolean) => (
    <label>
      {label}
      <input
        type="password"
        required
        minLength={isNew ? 12 : undefined}
        maxLength={200}
        autoComplete={isNew ? 'new-password' : 'current-password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );

  return (
    <form className="card form narrow" onSubmit={submit}>
      <strong>Change password</strong>
      {field('Current password', current, setCurrent, false)}
      {field('New password (at least 12 characters)', next, setNext, true)}
      {field('Repeat new password', repeat, setRepeat, true)}
      {msg && <div className={msg.ok ? 'ok-msg' : 'error'}>{msg.text}</div>}
      <div>
        <button className="primary" disabled={busy}>
          Change password
        </button>
      </div>
    </form>
  );
}
