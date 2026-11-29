'use client';

import Link from 'next/link';
import { AlertOctagon, AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useUiText } from '@/components/ui/use-ui-text';

export type ToastKind = 'info' | 'success' | 'warning' | 'error' | 'alert';
/** Severity of an `alert` toast; drives its colour and how long it stays. */
export type ToastSeverity = 'CRITICAL' | 'HIGH' | 'WARNING';
/** A link (`href`) or a handler (`onClick`). Either way the toast closes when it is used. */
export type ToastAction = { label: string; href?: string; onClick?: () => void };

export type ToastInput = {
  kind: ToastKind;
  /** Title. */
  operation: string;
  message?: string;
  /** `alert` only. Defaults to WARNING. */
  severity?: ToastSeverity;
  /** Localised severity text for the tag (defaults to the severity code). */
  severityLabel?: string;
  /** One mono line under the message, e.g. "Lisboa DC · core-sw-01 · 10.0.0.1". */
  meta?: string;
  action?: ToastAction;
  secondary?: ToastAction;
  /** Toasts with the same key are folded into one (timer restarted, "×2" shown). Default: kind + title + message. */
  dedupeKey?: string;
  /** Optional override in ms, always clamped to the kind minimum; 'sticky' stays until closed. */
  duration?: number | 'sticky';
};

type Toast = ToastInput & { id: number; key: string; duration: number | 'sticky'; count: number; version: number };

type ToastContextValue = {
  notify: (toast: ToastInput) => number;
  info: (operation: string, message: string, duration?: number) => number;
  success: (operation: string, message: string, duration?: number) => number;
  warning: (operation: string, message: string, duration?: number) => number;
  error: (operation: string, message: string, duration?: number) => number;
  /**
   * Replaces an open toast's content in place without counting a repeat (an escalation is a state change, not a
   * second occurrence). `count` sets ×N to a known value, such as an alert's real occurrence count. Nothing changes
   * when the content and count are the same. Returns false when the toast is no longer open.
   */
  update: (id: number, input: Partial<Omit<ToastInput, 'dedupeKey'>>, options?: { count?: number }) => boolean;
  dismiss: (id: number) => void;
  /** Whether the toast with this id is still on screen (or folded under "+N more"). */
  isOpen: (id: number) => boolean;
};

const ToastContext = createContext<ToastContextValue | undefined>(undefined);

/** At most this many toasts show; the rest fold into a "+N more" row. */
export const MAX_VISIBLE_TOASTS = 3;
const minimumDuration: Record<Exclude<ToastKind, 'alert'>, number> = { info: 5_000, success: 5_000, warning: 10_000, error: 15_000 };
const alertDuration: Record<ToastSeverity, number | 'sticky'> = { CRITICAL: 'sticky', HIGH: 30_000, WARNING: 15_000 };
const icons = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: XCircle };

function durationFor(input: ToastInput): number | 'sticky' {
  const minimum = input.kind === 'alert' ? alertDuration[input.severity ?? 'WARNING'] : minimumDuration[input.kind];
  if (input.duration === 'sticky' || minimum === 'sticky') return 'sticky';
  return Math.max(input.duration ?? minimum, minimum);
}

/** Errors and alerts interrupt a screen reader; everything else waits its turn. */
const isAssertive = (toast: Toast) => toast.kind === 'error' || toast.kind === 'alert';
const CONTENT_FIELDS = ['kind', 'operation', 'message', 'severity', 'severityLabel', 'meta'] as const;

/** An open dialog, modal or popover takes Escape first. */
const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
/** Escape in a field belongs to the field (clearing it, closing a native picker). */
const isEditable = (target: EventTarget | Element | null) => target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));

type Timer = { remaining: number; startedAt: number; handle?: number };

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const ui = useUiText();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const paused = hovered || focused || hidden;
  const pausedRef = useRef(paused);
  const timers = useRef(new Map<number, Timer>());
  const nextId = useRef(1);
  // The list as of the latest change, so notify() can fold duplicates before React re-renders.
  const toastsRef = useRef<Toast[]>([]);
  const commit = useCallback((next: Toast[]) => {
    toastsRef.current = next; setToasts(next);
    // The pointer or focus leaving with the last toast fires no leave event: start the next stack unpaused.
    if (!next.length) { setHovered(false); setFocused(false); setExpanded(false); }
  }, []);

  const clearTimer = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer?.handle !== undefined) window.clearTimeout(timer.handle);
    timers.current.delete(id);
  }, []);
  const dismiss = useCallback((id: number) => { clearTimer(id); commit(toastsRef.current.filter((toast) => toast.id !== id)); }, [clearTimer, commit]);
  const run = useCallback((id: number, timer: Timer) => {
    timer.startedAt = Date.now();
    timer.handle = window.setTimeout(() => dismiss(id), timer.remaining);
  }, [dismiss]);
  /** (Re)starts a toast's countdown from its full duration; it waits while the stack is paused. */
  const arm = useCallback((id: number, duration: number | 'sticky') => {
    clearTimer(id);
    if (duration === 'sticky') return;
    const timer: Timer = { remaining: duration, startedAt: Date.now() };
    timers.current.set(id, timer);
    if (!pausedRef.current) run(id, timer);
  }, [clearTimer, run]);

  // Hovering or focusing the stack, or hiding the tab, pauses every countdown (WCAG 2.2.1); the
  // progress bars follow through data-paused.
  useEffect(() => {
    pausedRef.current = paused;
    for (const [id, timer] of timers.current) {
      if (paused && timer.handle !== undefined) {
        window.clearTimeout(timer.handle);
        timers.current.set(id, { remaining: Math.max(0, timer.remaining - (Date.now() - timer.startedAt)), startedAt: timer.startedAt });
      } else if (!paused && timer.handle === undefined) run(id, timer);
    }
  }, [paused, run]);
  useEffect(() => {
    const sync = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);
  useEffect(() => { const all = timers.current; return () => { for (const timer of all.values()) if (timer.handle !== undefined) window.clearTimeout(timer.handle); all.clear(); }; }, []);

  const notify = useCallback((input: ToastInput) => {
    const key = input.dedupeKey ?? `${input.kind}|${input.operation}|${input.message ?? ''}`;
    const duration = durationFor(input);
    const existing = toastsRef.current.find((toast) => toast.key === key);
    if (existing) {
      const next = { ...existing, ...input, duration, count: existing.count + 1, version: existing.version + 1 };
      commit(toastsRef.current.map((toast) => toast.id === existing.id ? next : toast));
      arm(existing.id, duration);
      return existing.id;
    }
    const id = nextId.current++;
    commit([{ ...input, id, key, duration, count: 1, version: 0 }, ...toastsRef.current]);
    arm(id, duration);
    return id;
  }, [arm, commit]);
  const update = useCallback((id: number, input: Partial<Omit<ToastInput, 'dedupeKey'>>, options: { count?: number } = {}) => {
    const existing = toastsRef.current.find((toast) => toast.id === id);
    if (!existing) return false;
    const merged = { ...existing, ...input };
    const duration = durationFor(merged);
    const count = options.count !== undefined && Number.isFinite(options.count) ? Math.max(1, Math.floor(options.count)) : existing.count;
    const same = count === existing.count && duration === existing.duration && CONTENT_FIELDS.every((field) => merged[field] === existing[field]);
    if (same) return true;
    commit(toastsRef.current.map((toast) => toast.id === id ? { ...merged, duration, count, version: existing.version + 1 } : toast));
    arm(id, duration);
    return true;
  }, [arm, commit]);
  const make = useCallback((kind: Exclude<ToastKind, 'alert'>) => (operation: string, message: string, duration?: number) => notify({ kind, operation, message, duration }), [notify]);
  const isOpen = useCallback((id: number) => toastsRef.current.some((toast) => toast.id === id), []);
  const value = useMemo(() => ({ notify, update, info: make('info'), success: make('success'), warning: make('warning'), error: make('error'), dismiss, isOpen }), [dismiss, isOpen, make, notify, update]);

  // Escape closes the newest toast from anywhere on the page, not only with focus in the stack, while toasts show.
  // It yields to whoever handled it already, to an open dialog or popover (that closes first) and to form fields.
  const visible = toasts.length > 0;
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (isEditable(event.target) || isEditable(document.activeElement) || document.querySelector(DIALOG_SELECTOR)) return;
      const newest = toastsRef.current[0];
      if (!newest) return;
      event.preventDefault();
      dismiss(newest.id);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [dismiss, visible]);
  const shown = expanded ? toasts : toasts.slice(0, MAX_VISIBLE_TOASTS);
  const more = toasts.length - shown.length;
  const kindLabel = (toast: Toast) => ui(`common.ui.toast.${toast.kind}`);
  const announce = (toast: Toast) => [kindLabel(toast), toast.kind === 'alert' ? toast.severityLabel ?? toast.severity ?? 'WARNING' : '', toast.operation, toast.message, toast.meta].filter(Boolean).join('. ');

  return <ToastContext.Provider value={value}>
    {children}
    {/* One polite and one assertive live region, always mounted, holding text only; the visible stack is not live. */}
    <div className="toast-sr-only" role="status" aria-live="polite">{toasts.filter((toast) => !isAssertive(toast)).map((toast) => <p key={`${toast.id}-${toast.version}`}>{announce(toast)}</p>)}</div>
    <div className="toast-sr-only" role="alert" aria-live="assertive">{toasts.filter(isAssertive).map((toast) => <p key={`${toast.id}-${toast.version}`}>{announce(toast)}</p>)}</div>
    <section className="toast-region" aria-label={ui('ui.notifications')} hidden={!toasts.length}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}>
      {shown.map((toast) => {
        const severity = toast.kind === 'alert' ? toast.severity ?? 'WARNING' : undefined;
        const Icon = toast.kind === 'alert' ? (severity === 'CRITICAL' ? AlertOctagon : AlertTriangle) : icons[toast.kind];
        const close = () => dismiss(toast.id);
        const actions = [toast.action && { ...toast.action, primary: true }, toast.secondary && { ...toast.secondary, primary: false }].filter((item): item is ToastAction & { primary: boolean } => Boolean(item));
        return <article className="toast" key={toast.id} data-kind={toast.kind} data-severity={severity} data-paused={paused ? '' : undefined} data-sticky={toast.duration === 'sticky' ? '' : undefined}>
          <span className="toast-icon" aria-hidden="true"><Icon size={20} /></span>
          <div className="toast-copy">
            <p className="toast-title"><span className="toast-sr-only">{kindLabel(toast)}: </span>{severity && <span className="toast-severity">{toast.severityLabel ?? severity}</span>}{toast.operation}{toast.count > 1 && <span className="toast-repeat">×{toast.count}</span>}</p>
            {toast.message && <p className="toast-message">{toast.message}</p>}
            {toast.meta && <p className="toast-meta">{toast.meta}</p>}
          </div>
          <button type="button" className="toast-close" onClick={close} aria-label={ui('ui.closeNotification')}><X size={16} aria-hidden="true" /></button>
          {actions.length > 0 && <div className="toast-actions">{actions.map((item) => {
            const className = item.primary ? 'toast-action primary' : 'toast-action';
            const use = () => { item.onClick?.(); close(); };
            return item.href
              ? <Link key={item.label} className={className} href={item.href} onClick={use}>{item.label}</Link>
              : <button key={item.label} type="button" className={className} onClick={use}>{item.label}</button>;
          })}</div>}
          {toast.duration !== 'sticky' && <span className="toast-progress" aria-hidden="true"><i key={toast.version} style={{ animationDuration: `${toast.duration}ms` }} /></span>}
        </article>;
      })}
      {(more > 0 || (expanded && toasts.length > MAX_VISIBLE_TOASTS)) && <button type="button" className="toast-more" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        {expanded ? ui('common.ui.toast.showLess') : ui('common.ui.toast.more', undefined, { count: more })}
      </button>}
    </section>
  </ToastContext.Provider>;
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error('useToast must be used inside a ToastProvider');
  return context;
}

/** For shared components that may render outside a ToastProvider (isolated tests, embeds): no provider, no toast. */
export function useOptionalToast() {
  return useContext(ToastContext);
}
