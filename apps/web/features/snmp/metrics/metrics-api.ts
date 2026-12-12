import { apiFetch } from '@/lib/api/client';

/** Metric templates, device metric items/rules and history (API prefix /v1/metrics). Shapes follow metric-templates.service.ts. */
export const METRIC_VALUE_TYPES = ['GAUGE', 'COUNTER'] as const;
export const METRIC_FUNCTIONS = ['LAST', 'AVG', 'MIN', 'MAX'] as const;
export const METRIC_OPERATORS = ['GT', 'GE', 'LT', 'LE', 'EQ', 'NE'] as const;
export const METRIC_SEVERITIES = ['CRITICAL', 'HIGH', 'WARNING', 'INFO'] as const;
export const METRIC_INTERVALS = [5, 10, 15, 30, 60, 120, 360, 720, 1440] as const;
export const METRIC_UNITS = ['', '%', 's', 'ms', 'B', 'B/s', 'bit/s', 'pps', '/s', 'errors/s', 'count', 'load', '°C', 'W', 'V', 'A', 'rpm', 'state'] as const;
export const METRIC_LIMITS = { itemsPerTemplate: 50, rulesPerTemplate: 100, retentionMin: 1, retentionMax: 90, retentionDefault: 7, windowMinutesMax: 1440, noDataMin: 5, noDataMax: 10080, nameMax: 120, descriptionMax: 1000 } as const;

export type MetricValueType = typeof METRIC_VALUE_TYPES[number];
export type MetricFunction = typeof METRIC_FUNCTIONS[number];
export type MetricOperator = typeof METRIC_OPERATORS[number];
export type MetricSeverity = typeof METRIC_SEVERITIES[number];
export type MetricOutcome = 'OK' | 'TIMEOUT' | 'NO_SUCH_OBJECT' | 'INVALID_VALUE' | 'COUNTER_RESET' | 'ERROR';

export interface MetricItemDefinition { key: string; name: string; oid: string; perInterface?: boolean; valueType: MetricValueType; scale?: number; unit: string; intervalMinutes: number; retentionDays?: number; enabled?: boolean }
export interface MetricRuleDefinition { key: string; name: string; itemKey: string; function: MetricFunction; windowMinutes?: number; operator?: MetricOperator | null; threshold?: number | null; recoveryOperator?: MetricOperator | null; recoveryThreshold?: number | null; noDataMinutes?: number | null; severity: MetricSeverity; ignoreAdminDown?: boolean; enabled?: boolean }
export interface UnsupportedItem { key: string; name: string; oid: string; reason: 'TEXT_VALUE_NOT_SUPPORTED' | 'AGENT_METRIC_PHASE_2' }
export interface TemplateDefinition { items: MetricItemDefinition[]; rules: MetricRuleDefinition[]; unsupportedItems?: UnsupportedItem[] }

export interface MetricTemplateSummary { id: string; name: string; description: string | null; builtIn: boolean; builtInKey: string | null; currentVersion: number; /** Concurrency token: changes on every save. */ revision: number; itemCount: number; ruleCount: number; linkedDevices: number; outdatedDevices: number; updatedAt: string }
export interface MetricTemplateLink { deviceId: string; device: { id: string; name: string; type: string; managementIp: string | null; siteId: string | null }; appliedVersion: number; outdated: boolean; overrides: unknown; overrideCount: number; lastPropagatedAt: string | null; /** FAILED when the last propagation to this device failed (see lastErrorCode). */ status: 'OK' | 'FAILED'; lastErrorCode: string | null; linkedAt: string }
export interface MetricTemplateVersionInfo { version: number; changeNote: string | null; createdById: string | null; createdAt: string }
export interface MetricTemplate extends Omit<MetricTemplateSummary, 'itemCount' | 'ruleCount' | 'linkedDevices' | 'outdatedDevices'> { definition: TemplateDefinition; versions: MetricTemplateVersionInfo[]; createdAt: string; links: MetricTemplateLink[] }
export interface MetricTemplateVersion { templateId: string; version: number; definition: TemplateDefinition; changeNote: string | null; createdById: string | null; createdAt: string }

export interface FieldChange { field: string; from: unknown; to: unknown }
export interface EntryChange { kind: 'ITEM' | 'RULE'; key: string; name: string; change: 'ADDED' | 'REMOVED' | 'CHANGED'; fields: FieldChange[] }
export interface FieldError { path: string; code: string; message: string }
export interface PropagationPreviewDevice { deviceId: string; deviceName: string; fromVersion: number; toVersion: number; status: 'BLOCKED' | 'CHANGES' | 'UNCHANGED'; changes: EntryChange[]; preservedOverrides: Array<{ path: string; deviceValue: unknown; templateFrom: unknown; templateTo: unknown }>; droppedOverrides: string[]; errors: FieldError[] }
export interface PropagationPreview { templateId: string; toVersion: number; devices: PropagationPreviewDevice[] }
export interface PropagationResult { templateId: string; version: number; results: Array<{ deviceId: string; status: 'APPLIED' | 'UNCHANGED' | 'FAILED'; added?: number; updated?: number; archived?: number; droppedOverrides?: string[]; code?: string; message?: string }> }
export interface LinkResult { templateId: string; version: number; results: Array<{ deviceId: string; status: 'LINKED' | 'ALREADY_LINKED' | 'FAILED'; code?: string; message?: string }> }

export type InstanceStatus = 'DISABLED' | 'UNSUPPORTED' | 'OK' | 'ERROR' | 'NO_DATA';
export type ItemStatus = 'DISABLED' | 'PENDING' | 'OK' | 'UNSUPPORTED' | 'NO_DATA';
export interface DeviceMetricInstance { instance: string; label: string | null; adminUp: boolean | null; value: number | null; lastOutcome: MetricOutcome | null; lastObservedAt: string | null; lastOkAt: string | null; status: InstanceStatus }
export interface SharedTemplate { templateId: string; templateName: string; key: string }
export interface DeviceMetricItem { id: string; key: string; name: string; oid: string; perInterface: boolean; valueType: MetricValueType; unit: string; scale: number; intervalMinutes: number; retentionDays: number; enabled: boolean; lastPolledAt: string | null; templateId: string | null; templateName: string | null; overriddenFields: string[]; instances: DeviceMetricInstance[]; status: ItemStatus; /** Every linked template sharing this item; the item's own template keeps interval and retention. */ sharedWith?: SharedTemplate[] }
export interface DeviceMetricRuleState { instance: string; state: 'OK' | 'PROBLEM' | 'NO_DATA'; since: string | null; lastValue: number | null; lastEvaluatedAt: string | null; alert: { id: string; dedupKey: string; status: string; severity: string } | null }
export interface DeviceMetricRule { id: string; key: string; name: string; itemKey: string; function: MetricFunction; windowMinutes: number; operator: MetricOperator | null; threshold: number | null; recoveryOperator: MetricOperator | null; recoveryThreshold: number | null; noDataMinutes: number | null; severity: MetricSeverity; ignoreAdminDown: boolean; enabled: boolean; templateId: string | null; overriddenFields: string[]; states: DeviceMetricRuleState[] }
export interface DeviceMetricLink { templateId: string; templateName: string; builtIn: boolean; appliedVersion: number; currentVersion: number; outdated: boolean; overrides: unknown; lastPropagatedAt: string | null; /** FAILED when the last propagation to this device failed (see lastErrorCode). */ status: 'OK' | 'FAILED'; lastErrorCode: string | null }
export interface DeviceMetrics { deviceId: string; deviceName: string; snmpConfigured: boolean; eligible: boolean; links: DeviceMetricLink[]; items: DeviceMetricItem[]; rules: DeviceMetricRule[] }

export type HistoryResolution = 'AUTO' | 'RAW' | 'HOURLY' | 'DAILY';
export interface MetricHistoryPoint { t: string; value: number | null; min?: number | null; max?: number | null; count?: number; outcome?: MetricOutcome | null }
export interface MetricHistory { itemId: string; key: string; name: string; unit: string; instance: string | null; from: string; to: string; resolution: Exclude<HistoryResolution, 'AUTO'>; truncated: boolean; points: MetricHistoryPoint[]; gaps: Array<{ from: string; to: string }>; thresholds: DeviceMetricRule[] }

export type ItemOverridePatch = { enabled?: boolean; intervalMinutes?: number; reset?: Array<'enabled' | 'intervalMinutes'> };
export type RuleOverrideField = 'enabled' | 'threshold' | 'recoveryThreshold' | 'severity' | 'windowMinutes' | 'noDataMinutes';
export type RuleOverridePatch = { enabled?: boolean; threshold?: number | null; recoveryThreshold?: number | null; severity?: MetricSeverity; windowMinutes?: number; noDataMinutes?: number | null; reset?: RuleOverrideField[] };

const base = '/api/v1/metrics';
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const enc = encodeURIComponent;

export const metricsKeys = {
  templates: ['metrics', 'templates'] as const,
  template: (id: string) => ['metrics', 'template', id] as const,
  preview: (id: string, version: number) => ['metrics', 'preview', id, version] as const,
  device: (deviceId: string) => ['metrics', 'device', deviceId] as const,
  history: (deviceId: string, itemId: string, instance: string, from: string, to: string) => ['metrics', 'history', deviceId, itemId, instance, from, to] as const,
};

export const listMetricTemplates = () => apiFetch<MetricTemplateSummary[]>(`${base}/templates`);
export const getMetricTemplate = (id: string) => apiFetch<MetricTemplate>(`${base}/templates/${id}`);
export const getMetricTemplateVersion = (id: string, version: number) => apiFetch<MetricTemplateVersion>(`${base}/templates/${id}/versions/${version}`);
export const createMetricTemplate = (body: { name: string; description?: string; definition: TemplateDefinition; changeNote?: string }) => apiFetch<MetricTemplate>(`${base}/templates`, json('POST', body));
export const updateMetricTemplate = (id: string, body: { expectedVersion: number; expectedRevision?: number; name?: string; description?: string; definition?: TemplateDefinition; changeNote?: string }) => apiFetch<MetricTemplate>(`${base}/templates/${id}`, json('PUT', body));
export const deleteMetricTemplate = (id: string) => apiFetch<{ success: boolean }>(`${base}/templates/${id}`, { method: 'DELETE' });
export const cloneMetricTemplate = (id: string, name: string) => apiFetch<MetricTemplate>(`${base}/templates/${id}/clone`, json('POST', { name }));
export const previewMetricPropagation = (id: string) => apiFetch<PropagationPreview>(`${base}/templates/${id}/propagation-preview`);
export const propagateMetricTemplate = (id: string, expectedVersion: number, deviceIds?: string[]) => apiFetch<PropagationResult>(`${base}/templates/${id}/propagate`, json('POST', deviceIds ? { expectedVersion, deviceIds } : { expectedVersion }));
export const linkMetricTemplate = (id: string, deviceIds: string[]) => apiFetch<LinkResult>(`${base}/templates/${id}/links`, json('POST', { deviceIds }));
export const unlinkMetricTemplate = (id: string, deviceId: string) => apiFetch<{ success: boolean; archivedItems: number; archivedRules: number }>(`${base}/templates/${id}/links/${deviceId}`, { method: 'DELETE' });
export const getDeviceMetrics = (deviceId: string) => apiFetch<DeviceMetrics>(`${base}/devices/${deviceId}`);
export const getMetricHistory = (deviceId: string, itemId: string, query: { from?: string; to?: string; instance?: string; resolution?: HistoryResolution }) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
  const qs = params.toString();
  return apiFetch<MetricHistory>(`${base}/devices/${deviceId}/items/${itemId}/history${qs ? `?${qs}` : ''}`);
};
export const patchItemOverride = (deviceId: string, itemKey: string, body: ItemOverridePatch) => apiFetch<DeviceMetrics>(`${base}/devices/${deviceId}/items/${enc(itemKey)}`, json('PATCH', body));
export const patchRuleOverride = (deviceId: string, ruleKey: string, body: RuleOverridePatch) => apiFetch<DeviceMetrics>(`${base}/devices/${deviceId}/rules/${enc(ruleKey)}`, json('PATCH', body));
