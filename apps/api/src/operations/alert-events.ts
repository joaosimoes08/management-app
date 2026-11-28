/**
 * SSE contract for alert events on GET /operations/events (AF-F7).
 *
 * Every alert event is sent with SSE `event:` = `type` and `data:` = the AlertEvent JSON:
 * - type `alert.upserted` for change `opened` / `reopened`; `alert.updated` for `updated`, `repeated`, `resolved`.
 * - change: opened (new alert), reopened (a resolved alert came back), updated (severity, title, scope or workflow
 *   status changed: acknowledge, snooze, snooze expiry, escalation), repeated (only the occurrence count went up),
 *   resolved (manual or automatic).
 * - previousSeverity: only when the severity changed in this event.
 * - href: the in-app link path for the alert (the device page for trap alerts with a known device, else the alert's
 *   own action link, else /alertas).
 * Non-alert events (`snapshot`, `heartbeat`) are unchanged.
 */
export type AlertChange = 'opened' | 'reopened' | 'updated' | 'resolved' | 'repeated';
export type AlertEventSeverity = 'CRITICAL' | 'HIGH' | 'WARNING' | 'INFO';
export type AlertEventStatus = 'OPEN' | 'ACKNOWLEDGED' | 'SNOOZED' | 'RESOLVED';

export type AlertEvent = {
  type: 'alert.upserted' | 'alert.updated';
  change: AlertChange;
  alertId: string;
  siteId: string | null;
  source: string;
  severity: AlertEventSeverity;
  previousSeverity?: AlertEventSeverity;
  status: AlertEventStatus;
  title: string;
  href: string;
  /** ISO time of the change. */
  occurredAt: string;
};

export type AlertEventRow = { id: string; siteId: string | null; source: string; severity: string; status: string; title: string; actionHref: string | null; entityType: string | null; entityId: string | null };

/** Trap alerts open the device that sent the trap (Device 360) when it is known; other alerts keep their own link. */
export function alertLinkPath(alert: { source: string; actionHref: string | null; relatedDeviceId?: string | null; siteId: string | null }, fallback = '/') {
  if (alert.relatedDeviceId && (alert.source === 'SNMP_TRAP' || !alert.actionHref)) return `/infraestrutura/equipamentos/${encodeURIComponent(alert.relatedDeviceId)}${alert.siteId ? `?siteId=${encodeURIComponent(alert.siteId)}` : ''}`;
  return alert.actionHref ?? fallback;
}

export function alertEvent(alert: AlertEventRow, change: AlertChange, at: Date, relatedDeviceId?: string | null, previousSeverity?: string): AlertEvent {
  return {
    type: change === 'opened' || change === 'reopened' ? 'alert.upserted' : 'alert.updated',
    change, alertId: alert.id, siteId: alert.siteId, source: alert.source,
    severity: alert.severity as AlertEventSeverity,
    ...(previousSeverity && previousSeverity !== alert.severity ? { previousSeverity: previousSeverity as AlertEventSeverity } : {}),
    status: alert.status as AlertEventStatus, title: alert.title,
    href: alertLinkPath({ ...alert, relatedDeviceId }, '/alertas'),
    occurredAt: at.toISOString(),
  };
}
