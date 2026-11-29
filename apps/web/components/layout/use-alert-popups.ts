'use client';

import { useCallback, useEffect, useRef } from 'react';
import { useOptionalToast, type ToastInput, type ToastSeverity } from '@/components/ui/toast';
import { useUiText } from '@/components/ui/use-ui-text';
import { acknowledgeOperationalAlert, getOperationalAlert, type AlertDetail } from '@/features/operations/api';
import { alertTargetHref, severityName } from '@/features/operations/alert-meta';
import type { OperationEvent } from '@/features/operations/sse';
import { useOperationalEvents } from '@/features/operations/use-operational-events';
import { formatDateTime } from '@/lib/format/date';
import { localizeServerText } from '@/lib/i18n/server-text';
import { isUnavailableTopbarState, type TopbarState } from './topbar-state';

/** More than this many new alerts within the window fold into one summary toast. */
export const ALERT_BURST_LIMIT = 3;
export const ALERT_BURST_WINDOW_MS = 5_000;
/**
 * An alert recorded this long after its latest occurrence is a backfill (e.g. the one-time trap regroup after the
 * grouped-trap deploy), not news: it gets no pop-up. A fresh alert is recorded within one reconciler pass of its event.
 */
export const ALERT_BACKFILL_MS = 5 * 60_000;
/** Only these get a pop-up; WARNING and INFO only update the bell. */
const POPUP_SEVERITIES: readonly ToastSeverity[] = ['CRITICAL', 'HIGH'];
const severityRank: Record<ToastSeverity, number> = { CRITICAL: 0, HIGH: 1, WARNING: 2 };
/** Rank of any alert severity, most severe first; unknown values rank lowest. */
const eventRank: Record<string, number> = { CRITICAL: 0, HIGH: 1, WARNING: 2, INFO: 3 };
const rankOf = (severity: unknown) => (typeof severity === 'string' ? eventRank[severity.toUpperCase()] : undefined) ?? Number.POSITIVE_INFINITY;
const BURST_KEY = 'alert-burst';

const isPopupSeverity = (severity: string): severity is ToastSeverity => (POPUP_SEVERITIES as readonly string[]).includes(severity);
const isKnownSeverity = (severity: unknown): severity is string => typeof severity === 'string' && Object.hasOwn(eventRank, severity.toUpperCase());
const alertIdOf = (event: OperationEvent) => (event.data as { alertId?: unknown } | null)?.alertId;
/**
 * An event whose severity rose to HIGH or CRITICAL. The API sends previousSeverity only when it changed; anything but
 * a known severity string there (null, missing, garbage) is not an escalation.
 */
const isEscalation = (event: OperationEvent) => {
  const data = event.data as { severity?: unknown; previousSeverity?: unknown } | null;
  if (!data || !isKnownSeverity(data.previousSeverity) || !isKnownSeverity(data.severity) || !isPopupSeverity(data.severity.toUpperCase())) return false;
  return rankOf(data.severity) < rankOf(data.previousSeverity);
};
/**
 * Whether an `alert.updated` is worth re-reading for an open toast. The API does not only send change `repeated` for a
 * new occurrence: a trap repeat goes out as change `updated` with no previousSeverity (seen live on #253), and the
 * event never carries the count. So every update but `resolved` re-reads, and sync takes ×N from occurrenceCount.
 */
const isOpenToastUpdate = (event: OperationEvent) => (event.data as { change?: unknown } | null)?.change !== 'resolved';

/** Why an alert is read: a new alert (the pop-up rules apply), an escalation, or a repeat of an open toast. */
type Reason = 'new' | 'escalation' | 'repeat';
type Shown = { toastId: number; input: ToastInput };

export function useAlertPopups(topbarState: TopbarState) {
  const ui = useUiText();
  const toast = useOptionalToast();
  // Server time of the first successful topbar load: alerts that began earlier were already on the page.
  const since = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (since.current === undefined && !isUnavailableTopbarState(topbarState)) since.current = Date.parse(topbarState.updatedAt);
  }, [topbarState]);

  const decided = useRef(new Map<string, Shown | null>());
  // Per alert: the number of the latest read started, and of the latest one applied.
  const requested = useRef(new Map<string, number>());
  const applied = useRef(new Map<string, number>());
  const inFlight = useRef(new Map<string, number>());
  const recent = useRef<number[]>([]);
  const burst = useRef<{ toastId: number; severity: ToastSeverity } | undefined>(undefined);
  const latest = useRef({ ui, toast });
  useEffect(() => { latest.current = { ui, toast }; }, [ui, toast]);

  const show = useCallback((alert: AlertDetail, severity: ToastSeverity) => {
    const { ui: tx, toast: toasts } = latest.current;
    if (!toasts) return;
    const now = Date.now();
    recent.current = recent.current.filter((at) => now - at < ALERT_BURST_WINDOW_MS);
    if (recent.current.length >= ALERT_BURST_LIMIT) {
      // A storm: fold the rest into one summary that takes the most severe level folded so far.
      const open = burst.current && toasts.isOpen(burst.current.toastId) ? burst.current : undefined;
      const level = open && severityRank[open.severity] < severityRank[severity] ? open.severity : severity;
      const toastId = toasts.notify({ kind: 'alert', severity: level, severityLabel: severityName(level, tx), operation: tx('common.ui.toast.moreAlerts'), message: tx('common.ui.toast.moreAlertsHint'), action: { label: tx('common.ui.toast.openAlerts'), href: '/alertas?scope=all' }, dedupeKey: BURST_KEY });
      burst.current = { toastId, severity: level };
      decided.current.set(alert.id, null);
      return;
    }
    recent.current.push(now);
    const occurred = alert.lastOccurredAt ?? alert.firstOccurredAt;
    const meta = [alert.site?.name, alert.device?.name, alert.device?.managementIp, occurred ? formatDateTime(occurred, { timeStyle: 'short' }) : undefined].filter(Boolean).join(' · ');
    const input: ToastInput = {
      kind: 'alert', severity, severityLabel: severityName(severity, tx),
      operation: localizeServerText(tx, alert.title),
      ...(alert.detail ? { message: localizeServerText(tx, alert.detail) } : {}),
      ...(meta ? { meta } : {}),
      action: { label: tx('common.ui.toast.openAlert'), href: alertTargetHref(alert) ?? '/alertas?scope=all' },
      ...(alert.canAct && alert.status === 'OPEN' ? { secondary: { label: tx('operations.alerts.acknowledge'), onClick: () => { void acknowledgeOperationalAlert(alert.id).catch(() => latest.current.toast?.error(localizeServerText(latest.current.ui, alert.title), latest.current.ui('common.ui.toast.acknowledgeFailed'))); } } } : {}),
      dedupeKey: `alert:${alert.id}`,
    };
    const toastId = toasts.notify(input);
    // A new toast starts at the alert's own occurrence count, so ×N matches the dashboard from the start.
    if (alert.occurrenceCount !== undefined) toasts.update(toastId, {}, { count: alert.occurrenceCount });
    decided.current.set(alert.id, { toastId, input });
  }, []);

  /**
   * Brings an open toast in line with the alert: a higher severity upgrades it (never lowered), and ×N is set to the
   * alert's real occurrence count from this read, so it always equals the dashboard. An escalation is a state change:
   * it never adds a +1 of its own on top of that count. Only an OPEN alert is raised: an acknowledged or resolved one
   * keeps its toast's level and only gets its count.
   */
  const sync = useCallback((shown: Shown, alert: AlertDetail, severity: string) => {
    const { ui: tx, toast: toasts } = latest.current;
    if (!toasts) return;
    const current = shown.input.severity ?? 'WARNING';
    const raised = alert.status === 'OPEN' && isPopupSeverity(severity) && severityRank[severity] < severityRank[current];
    const input: ToastInput = raised
      ? { ...shown.input, severity, severityLabel: severityName(severity, tx), operation: localizeServerText(tx, alert.title), ...(alert.detail ? { message: localizeServerText(tx, alert.detail) } : {}) }
      : shown.input;
    toasts.update(shown.toastId, input, { count: alert.occurrenceCount });
    decided.current.set(alert.id, { toastId: shown.toastId, input });
  }, []);

  const apply = useCallback((alert: AlertDetail, reason: Reason, loadedSince: number) => {
    const toasts = latest.current.toast;
    if (!toasts) return;
    const severity = alert.severity.toUpperCase();
    const shown = decided.current.get(alert.id);
    if (shown && toasts.isOpen(shown.toastId)) { sync(shown, alert, severity); return; }
    if (reason === 'repeat') return; // its toast closed meanwhile
    if (reason === 'new' && decided.current.has(alert.id)) return; // decided meanwhile (an escalation, or closed)
    if (alert.status !== 'OPEN' || !isPopupSeverity(severity)) { if (reason === 'new') decided.current.set(alert.id, null); return; }
    if (reason === 'new') {
      const first = Date.parse(alert.firstOccurredAt ?? '');
      const last = Date.parse(alert.lastOccurredAt ?? '');
      const times = [first, last].filter(Number.isFinite);
      const began = times.length ? Math.min(...times) : Number.NaN;
      const backfill = Number.isFinite(first) && Number.isFinite(last) && first - last > ALERT_BACKFILL_MS;
      if (!Number.isFinite(began) || began < loadedSince || backfill) { decided.current.set(alert.id, null); return; }
    }
    show(alert, severity);
  }, [show, sync]);

  const read = useCallback((alertId: string, reason: Reason) => {
    const sequence = (requested.current.get(alertId) ?? 0) + 1;
    requested.current.set(alertId, sequence);
    inFlight.current.set(alertId, (inFlight.current.get(alertId) ?? 0) + 1);
    const loadedSince = since.current ?? Number.POSITIVE_INFINITY;
    getOperationalAlert(alertId).then((alert) => {
      if (sequence <= (applied.current.get(alertId) ?? 0)) return; // a newer read already applied: this one is stale
      applied.current.set(alertId, sequence);
      apply(alert, reason, loadedSince);
    }).catch(() => undefined /* not decided: a later event for this alert tries again; the bell still has it */).finally(() => {
      const left = (inFlight.current.get(alertId) ?? 1) - 1;
      if (left > 0) inFlight.current.set(alertId, left); else inFlight.current.delete(alertId);
    });
  }, [apply]);

  const onEvent = useCallback((event: OperationEvent) => {
    if (event.event !== 'alert.upserted' && event.event !== 'alert.updated') return;
    const alertId = alertIdOf(event);
    if (typeof alertId !== 'string' || !alertId || since.current === undefined || !latest.current.toast) return;
    if (isEscalation(event)) { read(alertId, 'escalation'); return; }
    const shown = decided.current.get(alertId);
    const open = Boolean(shown && latest.current.toast.isOpen(shown.toastId));
    // A resolved alert's open toast is left as it is, to run out on its own timer (or until closed, when sticky).
    if (event.event === 'alert.updated') { if (open && isOpenToastUpdate(event)) read(alertId, 'repeat'); return; }
    if (open) { read(alertId, 'repeat'); return; }
    // Decided already (toast closed or no pop-up), or a read for it is still on its way.
    if (decided.current.has(alertId) || inFlight.current.has(alertId)) return;
    read(alertId, 'new');
  }, [read]);

  useOperationalEvents({ onEvent });
}
