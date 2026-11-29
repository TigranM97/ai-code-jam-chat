import { useEffect, useSyncExternalStore } from 'react';
import { ApiRequestError } from './api';

export type ToastKind = 'error' | 'success' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
  /** Toasts with the same key replace each other (e.g. "connection lost" → "reconnected"). */
  key: string;
  /** Stays until dismissed (by the user or by code), instead of timing out. */
  sticky: boolean;
}

interface ToastOptions {
  key?: string;
  sticky?: boolean;
}

const DURATION_MS: Record<ToastKind, number> = { error: 7000, success: 4000, info: 5000 };
const MAX_TOASTS = 4;

let toasts: Toast[] = [];
let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function emit(next: Toast[]) {
  toasts = next;
  for (const l of listeners) l();
}

function remove(predicate: (t: Toast) => boolean) {
  const gone = toasts.filter(predicate);
  if (gone.length === 0) return;
  for (const t of gone) {
    clearTimeout(timers.get(t.id));
    timers.delete(t.id);
  }
  emit(toasts.filter((t) => !predicate(t)));
}

function show(kind: ToastKind, text: string, opts: ToastOptions = {}): number {
  // Same key, or the same message again: replace it (and restart its timer) instead of stacking.
  const key = opts.key ?? `${kind}:${text}`;
  remove((t) => t.key === key);
  const t: Toast = { id: nextId++, kind, text, key, sticky: opts.sticky ?? false };
  const kept = toasts.slice(-(MAX_TOASTS - 1));
  remove((old) => !kept.includes(old));
  emit([...kept, t]);
  if (!t.sticky) {
    timers.set(
      t.id,
      setTimeout(() => remove((x) => x.id === t.id), DURATION_MS[kind]),
    );
  }
  return t.id;
}

/**
 * App-wide toasts for things with no place on screen to report them: failed actions without an
 * inline error, lost connection, background refresh failures, confirmations after navigating away.
 * Usable outside React (query cache callbacks).
 */
export const toast = {
  error: (text: string, opts?: ToastOptions) => show('error', text, opts),
  success: (text: string, opts?: ToastOptions) => show('success', text, opts),
  info: (text: string, opts?: ToastOptions) => show('info', text, opts),
  dismiss: (idOrKey: number | string) =>
    remove((t) => (typeof idOrKey === 'number' ? t.id === idOrKey : t.key === idOrKey)),
  clear: () => remove(() => true),
};

/** The server's message for a failed request, or a generic one when it didn't answer. */
export function errorText(err: unknown, fallback = 'The server did not respond. Try again.'): string {
  return err instanceof ApiRequestError && err.body.error ? err.body.error : fallback;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const ICON: Record<ToastKind, string> = { error: '⚠', success: '✓', info: 'ℹ' };

/**
 * Renders the toasts. One polite live region; the toasts themselves have no role, so they don't
 * compete with the inline `alert`/`status` messages forms use.
 */
export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => toasts);
  // Signing out unmounts the app shell: nothing from that session should linger.
  useEffect(() => () => toast.clear(), []);
  return (
    <div className="toaster" aria-live="polite" aria-label="Notifications" data-testid="toaster">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`} data-testid="toast" data-kind={t.kind}>
          <span className="toast-icon" aria-hidden="true">
            {ICON[t.kind]}
          </span>
          <span className="toast-text">{t.text}</span>
          <button
            type="button"
            className="icon"
            aria-label="Dismiss notification"
            onClick={() => toast.dismiss(t.id)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
