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
const alertIdOf = (event: OperationEvent) => (event.data as { alertId?: unknown } | null)?.alertId;
/** An event whose severity rose (the API sends previousSeverity only when it changed) to HIGH or CRITICAL. */
const isEscalation = (event: OperationEvent) => {
  const data = event.data as { severity?: unknown; previousSeverity?: unknown } | null;
  if (!data || data.previousSeverity === undefined || typeof data.severity !== 'string' || !isPopupSeverity(data.severity.toUpperCase())) return false;
  return rankOf(data.severity) < rankOf(data.previousSeverity);
};

/**
 * Pop-up for a new HIGH or CRITICAL alert, from the `alert.upserted` events on the shared operations
 * stream. The event carries only the alert id, so the alert is read once to learn its severity.
 * - One decision per alert id. A repeat of an alert whose toast is still open folds into it (×N);
 *   once it is closed, the same alert never pops up again on this page.
 * - Alerts that began before the page's first topbar load (server time) never pop up, nor do any while
 *   that load has not succeeded. "Began" is the earlier of firstOccurredAt and lastOccurredAt, so a group alert
 *   opened now for traps received earlier counts from those traps.
 * - A backfill (recorded more than ALERT_BACKFILL_MS after its latest occurrence, such as the trap regroup) never pops.
 * - An escalation counts as new: an OPEN alert whose severity rises to HIGH or CRITICAL (an event with a less severe
 *   previousSeverity, normally `alert.updated` since #253) pops up even if it was already decided or its toast closed,
 *   and regardless of the load-time and backfill rules. A toast for it that is still open is upgraded in place (new
 *   severity and colour; CRITICAL then stays until closed). Other `alert.updated` events (same severity, a drop,
 *   workflow changes) do nothing.
 * - CRITICAL stays until closed (the toast kind's rule); the toast stack shows at most three.
 * - More than three new alerts within 5 s fold into one "More new alerts" toast (×N) linking to /alertas.
 */
export function useAlertPopups(topbarState: TopbarState) {
  const ui = useUiText();
  const toast = useOptionalToast();
  // Server time of the first successful topbar load: alerts that began earlier were already on the page.
  const since = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (since.current === undefined && !isUnavailableTopbarState(topbarState)) since.current = Date.parse(topbarState.updatedAt);
  }, [topbarState]);

  const decided = useRef(new Map<string, { toastId: number; input: ToastInput } | null>());
  const loading = useRef(new Set<string>());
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
    decided.current.set(alert.id, { toastId: toasts.notify(input), input });
  }, []);

  const escalate = useCallback((alertId: string) => {
    getOperationalAlert(alertId).then((alert) => {
      const toasts = latest.current.toast;
      const severity = alert.severity.toUpperCase();
      if (!toasts || alert.status !== 'OPEN' || !isPopupSeverity(severity)) return;
      const shown = decided.current.get(alertId);
      if (shown && toasts.isOpen(shown.toastId)) {
        // Upgrade the open toast in place: same dedupe key, so it stays one toast with the new severity and duration.
        const input: ToastInput = { ...shown.input, severity, severityLabel: severityName(severity, latest.current.ui), operation: localizeServerText(latest.current.ui, alert.title), ...(alert.detail ? { message: localizeServerText(latest.current.ui, alert.detail) } : {}) };
        decided.current.set(alertId, { toastId: toasts.notify(input), input });
        return;
      }
      show(alert, severity);
    }).catch(() => undefined /* the bell still has it */);
  }, [show]);

  const onEvent = useCallback((event: OperationEvent) => {
    if (event.event !== 'alert.upserted' && event.event !== 'alert.updated') return;
    const alertId = alertIdOf(event);
    if (typeof alertId !== 'string' || !alertId || since.current === undefined || !latest.current.toast) return;
    if (isEscalation(event)) { escalate(alertId); return; }
    if (event.event !== 'alert.upserted') return;
    if (decided.current.has(alertId)) {
      // The same alert again: fold into its toast while that is open, otherwise stay quiet.
      const shown = decided.current.get(alertId);
      if (shown && latest.current.toast.isOpen(shown.toastId)) latest.current.toast.notify(shown.input);
      return;
    }
    if (loading.current.has(alertId)) return;
    loading.current.add(alertId);
    const loadedSince = since.current;
    getOperationalAlert(alertId).then((alert) => {
      const first = Date.parse(alert.firstOccurredAt ?? '');
      const last = Date.parse(alert.lastOccurredAt ?? '');
      const times = [first, last].filter(Number.isFinite);
      const began = times.length ? Math.min(...times) : Number.NaN;
      const backfill = Number.isFinite(first) && Number.isFinite(last) && first - last > ALERT_BACKFILL_MS;
      const severity = alert.severity.toUpperCase();
      if (decided.current.has(alertId)) return; // an escalation decided it meanwhile
      if (alert.status !== 'OPEN' || !isPopupSeverity(severity) || !Number.isFinite(began) || began < loadedSince || backfill) { decided.current.set(alertId, null); return; }
      show(alert, severity);
    }).catch(() => undefined /* not decided: a later event for this alert tries again */).finally(() => loading.current.delete(alertId));
  }, [escalate, show]);

  useOperationalEvents({ onEvent });
}
