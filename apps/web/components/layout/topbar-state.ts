import { portugueseText, type UiText } from '@/components/ui/use-ui-text';

export interface TopbarAlert {
  id: string;
  /** HIGH is sent on its own by the API since PR #253 (no longer folded into CRITICAL); the bell handles both. */
  severity: 'CRITICAL' | 'HIGH' | 'WARNING' | 'INFO';
  title: string;
  detail: string;
  href: string;
  occurredAt: string;
  persistent?: boolean;
  /** Operational alerts only: whether the current user has read it. */
  read?: boolean;
  /** DEVICE_MISSING_CONFIG: one grouped alert per required config (id device-missing-config-<config>); clears itself when fixed. */
  kind?: string;
  /** Missing config key (rearImage, power) and how many devices lack it. `href` lists them, or opens the one device on its tab. */
  config?: string;
  count?: number;
}

export const MISSING_CONFIG_ALERT_KIND = 'DEVICE_MISSING_CONFIG';

/** A missing-config alert is persistent: "Limpar todos" never hides it, fixing the devices does. */
export function isMissingConfigAlert(alert: Pick<TopbarAlert, 'id' | 'kind'>): boolean {
  return alert.kind === MISSING_CONFIG_ALERT_KIND || alert.id.startsWith('device-missing-config');
}

export type TopbarBadgeSeverity = 'critical' | 'high' | 'warning' | 'neutral';
const badgeOrder: Array<[TopbarAlert['severity'], TopbarBadgeSeverity]> = [['CRITICAL', 'critical'], ['HIGH', 'high'], ['WARNING', 'warning']];

/** The bell badge takes the colour of the most severe alert it counts; neutral when only info or notifications. */
export function topbarBadgeSeverity(alerts: ReadonlyArray<Pick<TopbarAlert, 'severity'>>): TopbarBadgeSeverity {
  return badgeOrder.find(([severity]) => alerts.some((alert) => alert.severity === severity))?.[1] ?? 'neutral';
}

export interface TopbarState {
  environment: {
    state: 'OPERATIONAL' | 'DEGRADED' | 'UNAVAILABLE';
    setup?: { completed: boolean; completedAt?: string | null };
    services: { key: string; label: string; state: string }[];
  };
  alerts: TopbarAlert[];
  notificationUnreadCount?: number;
  processes: { id: string; label: string; detail: string; state: string; href: string }[];
  updatedAt: string;
}

const UNAVAILABLE_ALERT_ID = 'environment-unavailable';

/** True for the local fallback below (not loaded yet, or the request failed); the API never sends that alert id. */
export const isUnavailableTopbarState = (state: TopbarState) => state.alerts.some((alert) => alert.id === UNAVAILABLE_ALERT_ID);

/** Fallback state when GET /dashboard/topbar-state fails. */
export const unavailableTopbarState = (text: UiText = portugueseText): TopbarState => ({
  environment: {
    state: 'UNAVAILABLE',
    services: [
      { key: 'api', label: 'API', state: 'UNAVAILABLE' },
      { key: 'postgres', label: 'PostgreSQL', state: 'UNKNOWN' },
      { key: 'redis', label: 'Redis / BullMQ', state: 'UNKNOWN' },
    ],
  },
  alerts: [{
    id: UNAVAILABLE_ALERT_ID,
    severity: 'CRITICAL',
    title: text('shell.topbar.unavailableTitle'),
    detail: text('shell.topbar.unavailableDetail'),
    href: '/definicoes?tab=system',
    occurredAt: new Date().toISOString(),
  }],
  processes: [],
  updatedAt: new Date().toISOString(),
});
