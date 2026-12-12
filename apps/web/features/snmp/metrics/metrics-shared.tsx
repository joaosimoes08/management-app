'use client';

import type { ReactNode } from 'react';
import { ApiRequestError } from '@/lib/api/errors';
import type { UiText } from '@/components/ui/use-ui-text';
import { formatNumber } from '@/lib/format/date';
import type { FieldError, MetricOperator, MetricSeverity } from './metrics-api';

/** Error codes the metrics API returns; each has a metrics.error.<CODE> message in every language. */
export const METRIC_ERROR_CODES = ['METRIC_TEMPLATE_NOT_FOUND', 'METRIC_TEMPLATE_VERSION_NOT_FOUND', 'METRIC_TEMPLATE_INVALID', 'METRIC_KEY_CONFLICT', 'METRIC_TEMPLATE_NAME_TAKEN', 'METRIC_TEMPLATE_BUILT_IN_READ_ONLY', 'METRIC_TEMPLATE_VERSION_CONFLICT', 'METRIC_TEMPLATE_IN_USE', 'DEVICE_NOT_FOUND', 'METRIC_DEVICE_NOT_SNMP', 'METRIC_TEMPLATE_LINK_NOT_FOUND', 'METRIC_OVERRIDE_INVALID', 'METRIC_ITEM_NOT_FOUND', 'METRIC_RULE_NOT_FOUND', 'METRIC_ENTRY_NOT_LINKED', 'METRIC_HISTORY_RANGE_INVALID', 'METRIC_INSTANCE_REQUIRED', 'METRIC_APPLY_FAILED', 'FORBIDDEN'] as const;
const known = new Set<string>(METRIC_ERROR_CODES);
export const FIELD_ERROR_CODES = ['ADMIN_DOWN_NEEDS_INTERFACE_ITEM', 'BOOLEAN_INVALID', 'CONDITION_INCOMPLETE', 'CONDITION_REQUIRED', 'FIELD_NOT_OVERRIDABLE', 'FUNCTION_INVALID', 'INTERVAL_INVALID', 'ITEMS_EMPTY', 'ITEMS_REQUIRED', 'ITEMS_TOO_MANY', 'ITEM_UNKNOWN', 'KEY_DUPLICATE', 'KEY_INVALID', 'NAME_INVALID', 'NO_DATA_INVALID', 'OID_INVALID', 'OPERATOR_INVALID', 'RECOVERY_INCOMPLETE', 'RECOVERY_OVERLAPS_PROBLEM', 'RECOVERY_WITHOUT_CONDITION', 'RETENTION_INVALID', 'RULES_REQUIRED', 'RULES_TOO_MANY', 'RULE_UNKNOWN', 'SCALE_INVALID', 'SEVERITY_INVALID', 'THRESHOLD_INVALID', 'UNIT_INVALID', 'VALUE_TYPE_INVALID', 'WINDOW_INVALID'] as const;
const knownField = new Set<string>(FIELD_ERROR_CODES);

const statusCode = (error: ApiRequestError) => error.status === 403 ? 'FORBIDDEN' : undefined;

/** The metrics error code of a failed request, if any. */
export function metricErrorCode(error: unknown): string | undefined {
  if (!(error instanceof ApiRequestError)) return undefined;
  return error.code ?? statusCode(error);
}

/** One translated sentence for any failed metrics request: a known code gets its own message, anything else a generic one. */
export function metricErrorMessage(t: UiText, error: unknown, codeOverride?: string): string {
  const code = codeOverride ?? metricErrorCode(error);
  if (code && known.has(code)) {
    const details = error instanceof ApiRequestError ? (error.payload?.details ?? {}) as Record<string, unknown> : {};
    const params: Record<string, string | number> = {};
    for (const key of ['currentVersion', 'linkedDevices'] as const) if (typeof details[key] === 'number') params[key] = details[key] as number;
    if (Array.isArray(details.keys)) params.keys = (details.keys as unknown[]).join(', ');
    return t(`metrics.error.${code}`, undefined, params);
  }
  return t('metrics.error.generic');
}

/** Field errors of a METRIC_TEMPLATE_INVALID / METRIC_OVERRIDE_INVALID reply. */
export function metricFieldErrors(error: unknown): FieldError[] {
  if (!(error instanceof ApiRequestError)) return [];
  const fields = (error.payload?.details as { fields?: unknown } | undefined)?.fields;
  return Array.isArray(fields) ? fields.filter((field): field is FieldError => Boolean(field) && typeof (field as FieldError).path === 'string') : [];
}

export function fieldErrorText(t: UiText, error: FieldError): string {
  return knownField.has(error.code) ? t(`metrics.fieldError.${error.code}`) : t('metrics.error.generic');
}

export const OPERATOR_SYMBOL: Record<MetricOperator, string> = { GT: '>', GE: '≥', LT: '<', LE: '≤', EQ: '=', NE: '≠' };

export function formatMetricValue(value: number | null | undefined, unit: string): string {
  if (value == null || Number.isNaN(value)) return '—';
  const text = formatNumber(value, { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2 });
  if (!unit || unit === 'state' || unit === 'count') return text;
  return unit === '%' ? `${text}%` : `${text} ${unit}`;
}

export function formatInterval(minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
}

export function SeverityBadge({ t, severity }: { t: UiText; severity: MetricSeverity }) {
  return <span className="metric-severity" data-severity={severity}>{t(`metrics.severity.${severity}`)}</span>;
}

/** state-badge with a dot, the variants globals.css already themes. */
export function StateBadge({ variant, children, title }: { variant?: 'occupied' | 'free' | 'reserved' | 'excluded' | 'pending' | 'approved' | 'rejected' | 'inherited'; children: ReactNode; title?: string }) {
  return <span className={variant ? `state-badge ${variant}` : 'state-badge'} title={title}><i aria-hidden="true" />{children}</span>;
}
