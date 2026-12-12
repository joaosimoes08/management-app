'use client';

import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, BarChart3, Check, CircleSlash, Link2, Pencil, RefreshCw, RotateCcw, Unlink, X } from 'lucide-react';
import { PageToolbarPortal } from '@/components/layout/app-shell';
import { Modal } from '@/components/ui/modal';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useUiText, type UiText } from '@/components/ui/use-ui-text';
import { formatDateTime, formatNumber } from '@/lib/format/date';
import {
  getDeviceMetrics, getMetricHistory, linkMetricTemplate, listMetricTemplates, METRIC_INTERVALS, METRIC_LIMITS, METRIC_SEVERITIES, metricsKeys, patchItemOverride, patchRuleOverride, unlinkMetricTemplate,
  type DeviceMetricItem, type DeviceMetricLink, type DeviceMetricRule, type DeviceMetrics, type ItemOverridePatch, type MetricTemplateSummary, type RuleOverrideField, type RuleOverridePatch,
} from './metrics-api';
import { fieldErrorText, formatInterval, formatMetricValue, metricErrorCode, metricErrorMessage, metricFieldErrors, OPERATOR_SYMBOL, SeverityBadge, StateBadge } from './metrics-shared';
import { ruleCondition } from './template-editor';
import { MetricHistoryChart } from './metric-history-chart';

type Range = '1h' | '6h' | '24h' | '7d' | '30d' | 'custom';
const RANGES: Array<[Range, number]> = [['1h', 1], ['6h', 6], ['24h', 24], ['7d', 168], ['30d', 720], ['custom', 0]];
const toLocalInput = (time: number) => { const date = new Date(time - new Date(time).getTimezoneOffset() * 60_000); return date.toISOString().slice(0, 16); };
const rangeWindow = (hours: number) => { const to = Math.ceil(Date.now() / 60_000) * 60_000; return { from: new Date(to - hours * 3_600_000).toISOString(), to: new Date(to).toISOString() }; };

/** Problems with an open alert on this device; the Metrics tab badge. */
export const activeMetricAlerts = (metrics?: DeviceMetrics) => (metrics?.rules ?? []).reduce((sum, rule) => sum + rule.states.filter((state) => state.state !== 'OK' && state.alert && state.alert.status !== 'RESOLVED').length, 0);

const ITEM_STATUS_VARIANT = { OK: 'occupied', NO_DATA: 'reserved', PENDING: 'pending', UNSUPPORTED: 'excluded', DISABLED: undefined } as const;
type BadgeVariant = (typeof ITEM_STATUS_VARIANT)[keyof typeof ITEM_STATUS_VARIANT];
const SEVERITY_RANK: Record<string, number> = { CRITICAL: 4, HIGH: 3, WARNING: 2, INFO: 1 };

/** A duration in the active language's own units ("42 min", "3 Std.", "2 j"). */
export function formatAge(minutes: number): string {
  const [value, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 2880 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day'];
  return formatNumber(value, { style: 'unit', unit, unitDisplay: 'short' });
}
const minutesSince = (iso: string | null | undefined, now: number) => iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 60_000)) : null;
const latest = (values: Array<string | null | undefined>) => values.filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;
/** Clock time in the active locale; seconds when asked, and the date too when it is not today. */
export function clockTime(iso: string, seconds = false, now = Date.now()): string {
  const sameDay = new Date(iso).toDateString() === new Date(now).toDateString();
  return formatDateTime(iso, { ...(sameDay ? {} : { day: '2-digit', month: 'short' }), hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });
}

/** How many fields this device overrides on one linked template (items and rules). */
export function overrideCount(overrides: unknown): number {
  if (!overrides || typeof overrides !== 'object') return 0;
  let count = 0;
  for (const group of ['items', 'rules']) {
    const entries = (overrides as Record<string, unknown>)[group];
    if (entries && typeof entries === 'object') for (const fields of Object.values(entries)) if (fields && typeof fields === 'object') count += Object.keys(fields).length;
  }
  return count;
}

/** The status cell: one badge that says why, e.g. "OK · measured zero", "Warning · alert open 42 min", "No data · 35 min", "OID unsupported". */
export function itemStatusDetail(t: UiText, item: DeviceMetricItem, rules: DeviceMetricRule[], now = Date.now()): { variant: BadgeVariant; text: string } {
  if (item.status === 'DISABLED' || item.status === 'PENDING' || item.status === 'UNSUPPORTED') return { variant: ITEM_STATUS_VARIANT[item.status], text: t(`metrics.itemStatus.${item.status}`) };
  if (item.status === 'OK') {
    const open = rules.filter((rule) => rule.itemKey === item.key && rule.enabled).flatMap((rule) => rule.states.filter((state) => state.state === 'PROBLEM' && state.alert && state.alert.status !== 'RESOLVED').map((state) => ({ rule, state })))
      .sort((a, b) => (SEVERITY_RANK[b.rule.severity] ?? 0) - (SEVERITY_RANK[a.rule.severity] ?? 0))[0];
    if (open) return { variant: (SEVERITY_RANK[open.rule.severity] ?? 0) >= 3 ? 'excluded' : 'reserved', text: t('metrics.itemStatus.alertOpen', undefined, { severity: t(`metrics.severity.${open.rule.severity}`), duration: formatAge(minutesSince(open.state.since, now) ?? 0) }) };
    const fresh = item.instances.filter((entry) => entry.status === 'OK');
    if (!item.perInterface && fresh.length === 1 && fresh[0].value === 0) return { variant: 'occupied', text: t('metrics.itemStatus.measuredZero') };
    return { variant: 'occupied', text: t('metrics.itemStatus.OK') };
  }
  const failure = item.instances.map((entry) => entry.lastOutcome).find((outcome) => outcome && outcome !== 'OK' && outcome !== 'NO_SUCH_OBJECT');
  if (failure) return { variant: 'excluded', text: t('metrics.itemStatus.collectionError', undefined, { outcome: t(`metrics.outcome.${failure}`) }) };
  const since = minutesSince(latest(item.instances.map((entry) => entry.lastOkAt)), now);
  return { variant: 'reserved', text: since == null ? t('metrics.itemStatus.NO_DATA') : t('metrics.itemStatus.noDataFor', undefined, { duration: formatAge(since) }) };
}

/** Last sample cell: the time of the latest good sample, "Last OK hh:mm" once it went stale or failed, or "Never". */
export function lastSampleText(t: UiText, item: DeviceMetricItem, now = Date.now()): string {
  const fresh = latest(item.instances.filter((entry) => entry.status === 'OK').map((entry) => entry.lastObservedAt));
  if (item.status === 'OK' && fresh) return clockTime(fresh, true, now);
  const lastOk = latest(item.instances.map((entry) => entry.lastOkAt));
  return lastOk ? t('metrics.device.lastOk', undefined, { time: clockTime(lastOk, false, now) }) : t('metrics.device.never');
}

/** Alert rule cell: "High > 90%", "Off" when the rule is disabled, "—" when no rule watches the item. */
export function alertRuleText(t: UiText, item: DeviceMetricItem, rules: DeviceMetricRule[]): string {
  const watching = rules.filter((rule) => rule.itemKey === item.key);
  if (!watching.length) return '—';
  const rule = watching.find((entry) => entry.enabled) ?? watching[0];
  const more = watching.length > 1 ? ` · ${t('metrics.device.moreRules', undefined, { count: watching.length - 1 })}` : '';
  if (!rule.enabled) return `${t('metrics.off')}${more}`;
  const condition = rule.operator && rule.threshold != null ? `${OPERATOR_SYMBOL[rule.operator]} ${formatMetricValue(rule.threshold, item.unit)}` : rule.noDataMinutes ? t('metrics.editor.noDataAfter', undefined, { duration: formatInterval(rule.noDataMinutes) }) : '—';
  return `${t(`metrics.severity.${rule.severity}`)} ${condition}${more}`;
}

/** SNMP › Equipment › Metrics: linked templates, items and rules with per-device overrides, history chart and item-state cards. */
export function DeviceMetricsPanel({ deviceId, deviceName, canOperate }: { deviceId: string; deviceName: string; canOperate: boolean }) {
  const t = useUiText();
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirm();
  const { data: metrics, isLoading, isError, error, refetch: refetchMetrics, isFetching: metricsFetching } = useQuery({ queryKey: metricsKeys.device(deviceId), queryFn: () => getDeviceMetrics(deviceId), retry: false, refetchInterval: 60_000 });
  const { data: templates, isLoading: templatesLoading, isError: templatesFailed, refetch: refetchTemplates, isFetching: templatesFetching } = useQuery({ queryKey: metricsKeys.templates, queryFn: listMetricTemplates, enabled: canOperate });
  const [linkOpen, setLinkOpen] = useState(false);
  const [editItem, setEditItem] = useState<string | null>(null);
  const [chartItem, setChartItem] = useState<string | null>(null);
  const [instance, setInstance] = useState<string>('');
  const [range, setRange] = useState<Range>('24h');
  const [span, setSpan] = useState(() => rangeWindow(24));
  const [custom, setCustom] = useState(() => ({ from: toLocalInput(Date.now() - 86_400_000), to: toLocalInput(Date.now()) }));
  const [editRule, setEditRule] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const setData = (value: DeviceMetrics) => queryClient.setQueryData(metricsKeys.device(deviceId), value);
  const done = (message: string) => { setActionError(null); setNotice(message); };
  const failed = (failure: unknown) => { setNotice(''); setActionError(failure); };
  const itemPatch = useMutation({ mutationFn: ({ key, body }: { key: string; body: ItemOverridePatch }) => patchItemOverride(deviceId, key, body), onSuccess: (value) => { setData(value); setEditItem(null); done(t('metrics.device.overrideSaved')); }, onError: failed });
  const rulePatch = useMutation({ mutationFn: ({ key, body }: { key: string; body: RuleOverridePatch }) => patchRuleOverride(deviceId, key, body), onSuccess: (value) => { setData(value); setEditRule(null); done(t('metrics.device.overrideSaved')); }, onError: failed });
  const refreshAll = () => { void queryClient.invalidateQueries({ queryKey: metricsKeys.device(deviceId) }); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); };
  const link = useMutation({
    mutationFn: (templateId: string) => linkMetricTemplate(templateId, [deviceId]),
    onSuccess: (result) => { const row = result.results[0]; setLinkOpen(false); if (row?.status === 'FAILED') failed({ code: row.code }); else done(t('metrics.device.linked')); refreshAll(); },
    onError: failed,
  });
  const unlink = useMutation({ mutationFn: (templateId: string) => unlinkMetricTemplate(templateId, deviceId), onSuccess: () => { done(t('metrics.editor.unlinked')); refreshAll(); }, onError: failed });

  const items = useMemo(() => metrics?.items ?? [], [metrics]);
  const selectedItem = items.find((item) => item.id === chartItem) ?? items.find((item) => item.enabled && item.status === 'OK') ?? items[0];
  const instanceValue = selectedItem?.perInterface ? (selectedItem.instances.some((entry) => entry.instance === instance) ? instance : selectedItem.instances[0]?.instance ?? '') : '';
  const historyEnabled = Boolean(selectedItem) && (!selectedItem!.perInterface || Boolean(instanceValue));
  const history = useQuery({ queryKey: metricsKeys.history(deviceId, selectedItem?.id ?? '', instanceValue, span.from, span.to), queryFn: () => getMetricHistory(deviceId, selectedItem!.id, { from: span.from, to: span.to, instance: instanceValue || undefined }), enabled: historyEnabled, retry: false });

  const linkedIds = new Set(metrics?.links.map((entry) => entry.templateId));
  const available = (templates ?? []).filter((template) => !linkedIds.has(template.id));
  const linkReason = !metrics ? undefined : !metrics.eligible ? t('metrics.device.notEligible') : !metrics.snmpConfigured ? t('metrics.device.snmpNotConfigured') : templatesLoading ? t('metrics.device.templatesLoading') : templatesFailed && !templates ? t('metrics.device.templatesFailed') : !available.length ? t('metrics.device.allLinked') : undefined;
  const pickRange = (value: Range, hours: number) => { setRange(value); if (value !== 'custom') setSpan(rangeWindow(hours)); };
  const applyCustom = (event: FormEvent) => { event.preventDefault(); const from = new Date(custom.from), to = new Date(custom.to); if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) setSpan({ from: from.toISOString(), to: to.toISOString() }); };
  const askUnlink = async (templateId: string, name: string) => {
    if (await confirm({ title: t('metrics.unlink.title'), message: t('metrics.unlink.message', undefined, { template: name, device: deviceName }), confirmLabel: t('metrics.unlink.confirm'), destructive: true })) unlink.mutate(templateId);
  };
  const resetItem = async (item: DeviceMetricItem) => {
    if (await confirm({ title: t('metrics.device.resetTitle'), message: t('metrics.device.resetMessage', undefined, { name: item.name }), confirmLabel: t('metrics.device.reset') })) itemPatch.mutate({ key: item.key, body: { reset: item.overriddenFields as Array<'enabled' | 'intervalMinutes'> } });
  };


  if (isLoading) return <div className="empty-context" role="status"><Activity size={22} /><strong>{t('metrics.device.loading')}</strong></div>;
  if (isError || !metrics) {
    const code = metricErrorCode(error);
    return <div className="empty-context"><CircleSlash size={22} /><strong>{code === 'METRIC_DEVICE_NOT_SNMP' ? t('metrics.device.notEligibleTitle') : t('metrics.device.loadFailed')}</strong><span>{metricErrorMessage(t, error)}</span></div>;
  }

  const instances = items.flatMap((item) => item.instances.map((entry) => ({ item, entry })));
  const zero = instances.filter(({ entry }) => entry.status === 'OK' && entry.value === 0);
  const noData = items.filter((item) => item.enabled && (item.status === 'NO_DATA' || item.status === 'PENDING'));
  const errored = instances.filter(({ entry }) => entry.status === 'ERROR' || entry.status === 'UNSUPPORTED');
  const fieldErrors = metricFieldErrors(actionError);

  return <><PageToolbarPortal><div className="metrics-toolbar">
    <button type="button" className="topbar-action secondary-button snmp-action-button" disabled={metricsFetching} aria-describedby={metricsFetching ? 'metrics-refresh-reason' : undefined} onClick={() => { void refetchMetrics(); if (canOperate) void refetchTemplates(); }}><RefreshCw size={14} aria-hidden="true" className={metricsFetching ? 'spin' : ''} /> {t('metrics.action.refresh')}</button>
    {metricsFetching && <span id="metrics-refresh-reason" className="metrics-sr-only" role="status">{t('metrics.device.refreshing')}</span>}
  </div></PageToolbarPortal>
  <section className="metrics-panel metrics-device" aria-label={t('metrics.device.title')}>
    {!metrics.snmpConfigured && <p className="ipam-scope-note" role="note">{t('metrics.device.snmpNotConfiguredNote')}</p>}
    {!canOperate && <p className="ipam-scope-note" role="note">{t('metrics.device.readOnlyNote')}</p>}
    {notice && <div className="ipam-alert" role="status"><Check size={15} />{notice}</div>}
    {actionError != null && <div className="ipam-alert error" role="alert"><X size={15} /><span>{metricErrorMessage(t, actionError, (actionError as { code?: string }).code)}{fieldErrors.length > 0 && <ul className="metrics-field-errors">{fieldErrors.map((entry, index) => <li key={index}>{entry.path}: {fieldErrorText(t, entry)}</li>)}</ul>}</span></div>}

    <div className="metrics-linked">
      <div className="metrics-linked-head">
        <div><h2>{t('metrics.device.linkedTemplates')}</h2><p className="panel-description">{t('metrics.device.linkedSubtitle')}</p></div>
        {canOperate && <Tip text={linkReason}><button type="button" className="primary-button metrics-primary metrics-link-button" aria-disabled={linkReason || link.isPending ? 'true' : undefined} aria-describedby={linkReason ? 'metrics-link-reason' : undefined} onClick={() => { if (!linkReason && !link.isPending) setLinkOpen(true); }}><Link2 size={14} aria-hidden="true" /> {t('metrics.device.linkTemplate')}</button></Tip>}
        {canOperate && linkReason && <span id="metrics-link-reason" className="metrics-sr-only">{linkReason}</span>}
        {canOperate && metrics.eligible && metrics.snmpConfigured && (templatesLoading || (templatesFailed && !templates)) && <p className={`metrics-link-state${templatesFailed ? ' is-error' : ''}`} role={templatesFailed ? 'alert' : 'status'}>
          {templatesFailed ? <><AlertTriangle size={13} aria-hidden="true" /> {t('metrics.device.templatesFailed')} <button type="button" className="secondary-button" disabled={templatesFetching} onClick={() => void refetchTemplates()}><RefreshCw size={12} aria-hidden="true" className={templatesFetching ? 'spin' : ''} /> {t('metrics.action.retry')}</button></> : t('metrics.device.templatesLoading')}
        </p>}
      </div>
      {!metrics.links.length ? <p className="panel-description">{canOperate ? t('metrics.device.noLinksOperator') : t('metrics.device.noLinks')}</p>
        : <ul className="metrics-chip-list">{metrics.links.map((entry) => <TemplateChip key={entry.templateId} t={t} entry={entry} canOperate={canOperate} unlink={() => void askUnlink(entry.templateId, entry.templateName)} />)}</ul>}
    </div>

    <div className="metrics-state-cards">
      <StateCard t={t} tone="blue" icon={<Check size={16} />} title={t('metrics.device.card.measuredZero')} count={zero.length} text={t('metrics.device.card.measuredZeroText')} examples={zero.slice(0, 3).map(({ item, entry }) => `${item.name}${entry.label ? ` · ${entry.label}` : ''}: ${formatMetricValue(0, item.unit)}`)} />
      <StateCard t={t} tone="amber" icon={<CircleSlash size={16} />} title={t('metrics.device.card.noData')} count={noData.length} text={t('metrics.device.card.noDataText')} examples={noData.slice(0, 3).map((item) => `${item.name} · ${item.lastPolledAt ? t('metrics.device.lastPolled', undefined, { time: formatDateTime(item.lastPolledAt) }) : t('metrics.itemStatus.PENDING')}`)} />
      <StateCard t={t} tone="red" icon={<AlertTriangle size={16} />} title={t('metrics.device.card.error')} count={errored.length} text={t('metrics.device.card.errorText')} examples={errored.slice(0, 3).map(({ item, entry }) => `${item.name}${entry.label ? ` · ${entry.label}` : ''}: ${entry.lastOutcome ? t(`metrics.outcome.${entry.lastOutcome}`) : '—'}`)} />
    </div>

    <div className="metrics-section-head"><h2 className="metrics-section-title">{t('metrics.device.items')}</h2><p className="panel-description">{t('metrics.device.itemsHelp')}</p></div>
    {!items.length ? <div className="empty-context"><BarChart3 size={22} /><strong>{t('metrics.device.noItems')}</strong><span>{canOperate ? t('metrics.device.noItemsHint') : ''}</span></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table metrics-items-table">
      <thead><tr><th scope="col">{t('metrics.col.item')}</th><th scope="col">{t('metrics.col.lastValue')}</th><th scope="col">{t('metrics.col.status')}</th><th scope="col">{t('metrics.col.lastSample')}</th><th scope="col">{t('metrics.col.alertRule')}</th><th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th></tr></thead>
      <tbody>{items.map((item) => <ItemRow key={item.id} t={t} item={item} rules={metrics.rules} canOperate={canOperate} selected={selectedItem?.id === item.id} editing={editItem === item.key} busy={itemPatch.isPending} chart={() => setChartItem(item.id)} edit={() => setEditItem(editItem === item.key ? null : item.key)} reset={() => void resetItem(item)} save={(body) => itemPatch.mutate({ key: item.key, body })} />)}</tbody>
    </table></div>}

    {selectedItem && <div className="metrics-history-card">
      <div className="metrics-history-head">
        <h2>{t('metrics.device.historyTitle', undefined, { name: selectedItem.name, range: range === 'custom' ? `${clockTime(span.from)} – ${clockTime(span.to)}` : t(`metrics.range.last.${range}`) })}</h2>
        <div className="metrics-history-controls">
          {selectedItem.perInterface && <label><span>{t('metrics.device.interface')}</span><select value={instanceValue} onChange={(event) => setInstance(event.target.value)}>{selectedItem.instances.map((entry) => <option key={entry.instance} value={entry.instance}>{entry.label || entry.instance}</option>)}</select></label>}
          <div className="metrics-segmented" role="group" aria-label={t('metrics.device.range')}>{RANGES.map(([value, hours]) => <button key={value} type="button" aria-pressed={range === value} onClick={() => pickRange(value, hours)}>{t(`metrics.range.${value}`)}</button>)}</div>
        </div>
      </div>
      {range === 'custom' && <form className="metrics-custom-range" onSubmit={applyCustom}><label><span>{t('metrics.device.from')}</span><input type="datetime-local" value={custom.from} onChange={(event) => setCustom({ ...custom, from: event.target.value })} /></label><label><span>{t('metrics.device.to')}</span><input type="datetime-local" value={custom.to} onChange={(event) => setCustom({ ...custom, to: event.target.value })} /></label><button type="submit" className="secondary-button">{t('metrics.device.applyRange')}</button></form>}
      {selectedItem.perInterface && !selectedItem.instances.length ? <p className="panel-description">{t('metrics.device.noInstances')}</p>
        : history.isError ? <div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, history.error)}</div>
        : history.data ? <MetricHistoryChart history={history.data} />
        : <div className="empty-context" role="status"><strong>{t('metrics.device.historyLoading')}</strong></div>}
    </div>}

    <h2 className="metrics-section-title">{t('metrics.device.rules')}</h2>
    {!metrics.rules.length ? <div className="empty-context"><strong>{t('metrics.device.noRules')}</strong></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
      <thead><tr><th scope="col">{t('metrics.col.rule')}</th><th scope="col">{t('metrics.col.condition')}</th><th scope="col">{t('metrics.col.severity')}</th><th scope="col">{t('metrics.col.state')}</th><th scope="col">{t('metrics.col.enabled')}</th>{canOperate && <th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th>}</tr></thead>
      <tbody>{metrics.rules.map((rule) => <RuleRow key={rule.id} t={t} rule={rule} item={items.find((item) => item.key === rule.itemKey)} canOperate={canOperate} editing={editRule === rule.key} busy={rulePatch.isPending} edit={() => setEditRule(editRule === rule.key ? null : rule.key)} save={(body) => rulePatch.mutate({ key: rule.key, body })} />)}</tbody>
    </table></div>}
    {linkOpen && <LinkTemplateDialog t={t} templates={available} busy={link.isPending} close={() => setLinkOpen(false)} submit={(templateId) => link.mutate(templateId)} />}
    {confirmDialog}
  </section></>;
}

/** A visible tooltip on hover and keyboard focus; the wrapped control keeps its own accessible name. */
function Tip({ text, children }: { text?: string; children: ReactNode }) {
  if (!text) return <>{children}</>;
  return <span className="metrics-tip">{children}<span className="metrics-tip-text" aria-hidden="true">{text}</span></span>;
}

/** A link's last propagation error: the translated code, without placeholders the link row cannot fill. */
export function linkErrorText(t: UiText, code: string | null): string {
  if (code === 'METRIC_KEY_CONFLICT') return t('metrics.device.linkKeyConflict');
  const text = code ? metricErrorMessage(t, null, code) : '';
  return !text || text.includes('{') ? t('metrics.device.linkFailed') : text;
}

function TemplateChip({ t, entry, canOperate, unlink }: { t: UiText; entry: DeviceMetricLink; canOperate: boolean; unlink: () => void }) {
  const overrides = overrideCount(entry.overrides);
  const failedLink = entry.status === 'FAILED' || Boolean(entry.lastErrorCode);
  return <li className={failedLink ? 'metrics-template-chip is-failed' : 'metrics-template-chip'}>
    <strong>{entry.templateName}</strong>
    {entry.builtIn && <span className="metrics-builtin-badge">{t('metrics.device.builtIn')}</span>}
    <span className="metrics-version-badge">v{entry.appliedVersion}</span>
    {entry.outdated && <StateBadge variant="reserved" title={t('metrics.device.outdatedHint')}>{t('metrics.device.newerVersion', undefined, { version: entry.currentVersion })}</StateBadge>}
    {overrides > 0 && <span className="metrics-override-count" title={t('metrics.device.overrideCountHint')}>{t('metrics.device.overrideCount', undefined, { count: overrides })}</span>}
    {failedLink && <span className="metrics-link-error" role="note"><AlertTriangle size={12} aria-hidden="true" />{linkErrorText(t, entry.lastErrorCode)}</span>}
    {canOperate && <Tip text={t('metrics.unlink.action')}><button type="button" className="icon-button subtle" aria-label={t('metrics.unlink.namedTemplate', undefined, { name: entry.templateName })} onClick={unlink}><Unlink size={13} aria-hidden="true" /></button></Tip>}
  </li>;
}

function LinkTemplateDialog({ t, templates, busy, close, submit }: { t: UiText; templates: MetricTemplateSummary[]; busy: boolean; close: () => void; submit: (templateId: string) => void }) {
  const [chosen, setChosen] = useState('');
  const fieldId = useId();
  const reason = !chosen ? t('metrics.device.chooseTemplate') : undefined;
  return <Modal title={t('metrics.device.linkTemplate')} close={close}>
    <form className="modal-form" onSubmit={(event) => { event.preventDefault(); if (!reason && !busy) submit(chosen); }}>
      <p className="panel-description">{t('metrics.device.linkDialog.description')}</p>
      <label>{t('metrics.device.templateToLink')}<select value={chosen} autoFocus onChange={(event) => setChosen(event.target.value)}>
        <option value="">{t('metrics.device.chooseTemplateOption')}</option>
        {templates.map((template) => <option key={template.id} value={template.id}>{template.name} · v{template.currentVersion}{template.builtIn ? ` · ${t('metrics.device.builtIn')}` : ''}</option>)}
      </select></label>
      {reason && <p id={`${fieldId}-reason`} className="metrics-field-hint">{reason}</p>}
      <div className="modal-actions"><button type="button" className="secondary-button" onClick={close}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary" aria-disabled={reason || busy ? 'true' : undefined} aria-describedby={reason ? `${fieldId}-reason` : undefined}><Link2 size={14} aria-hidden="true" /> {t('metrics.device.link')}</button></div>
    </form>
  </Modal>;
}

function ItemRow({ t, item, rules, canOperate, selected, editing, busy, chart, edit, reset, save }: { t: UiText; item: DeviceMetricItem; rules: DeviceMetricRule[]; canOperate: boolean; selected: boolean; editing: boolean; busy: boolean; chart: () => void; edit: () => void; reset: () => void; save: (body: ItemOverridePatch) => void }) {
  const single = !item.perInterface ? item.instances[0] : undefined;
  const sharers = itemSharers(item);
  const status = itemStatusDetail(t, item, rules);
  const overridden = item.overriddenFields.length > 0;
  return <>
    <tr className={selected || editing ? 'is-selected' : ''}>
      <td data-label={t('metrics.col.item')}><strong>{item.name}</strong><small className="mono">{item.key}{item.templateName ? ` · ${item.templateName}` : ''}</small>
        <small>{t('metrics.device.every', undefined, { interval: formatInterval(item.intervalMinutes) })}{sharers.length > 0 && item.templateName ? ` · ${t('metrics.device.intervalSetBy', undefined, { name: item.templateName })}` : ''}{overridden && <> <OverrideMark t={t} /></>}</small>
        {sharers.length > 0 && <SharedWith t={t} sharers={sharers} />}</td>
      <td data-label={t('metrics.col.lastValue')} className="mono">{item.perInterface ? t('metrics.device.instances', undefined, { count: item.instances.length, ok: item.instances.filter((entry) => entry.status === 'OK').length }) : formatMetricValue(single?.value, item.unit)}</td>
      <td data-label={t('metrics.col.status')}><StateBadge variant={status.variant}>{status.text}</StateBadge></td>
      <td data-label={t('metrics.col.lastSample')} className="mono">{lastSampleText(t, item)}</td>
      <td data-label={t('metrics.col.alertRule')}>{alertRuleText(t, item, rules)}</td>
      <td className="table-actions"><span className="button-row metrics-row-actions">
        <button type="button" className="secondary-button" aria-pressed={selected} aria-label={t('metrics.device.chartNamed', undefined, { name: item.name })} onClick={chart}><BarChart3 size={13} aria-hidden="true" /> {t('metrics.device.chart')}</button>
        {canOperate && <button type="button" className="secondary-button" aria-expanded={editing} aria-label={t('metrics.device.itemOverrideNamed', undefined, { name: item.name })} onClick={edit}><Pencil size={13} aria-hidden="true" /> {t('metrics.device.override')}</button>}
        {canOperate && overridden && <button type="button" className="secondary-button" disabled={busy} aria-label={t('metrics.device.resetNamed', undefined, { name: item.name })} onClick={reset}><RotateCcw size={13} aria-hidden="true" /> {t('metrics.device.reset')}</button>}
      </span></td>
    </tr>
    {editing && <tr className="metrics-override-row"><td colSpan={6}><ItemOverrideForm t={t} item={item} busy={busy} cancel={edit} save={save} /></td></tr>}
  </>;
}

/** Templates that share this item, oldest first (sharedWith); the item's own template owns interval and retention. */
export function itemSharers(item: DeviceMetricItem) {
  const seen = new Set<string>();
  return (item.sharedWith ?? []).filter((entry) => entry.templateId !== item.templateId && !seen.has(entry.templateId) && Boolean(seen.add(entry.templateId)));
}

function SharedWith({ t, sharers }: { t: UiText; sharers: Array<{ templateName: string }> }) {
  const all = t('metrics.device.sharedWith', undefined, { name: sharers.map((entry) => entry.templateName).join(', ') });
  return <small className="metrics-shared-from">{t('metrics.device.sharedWith', undefined, { name: sharers[0].templateName })}
    {sharers.length > 1 && <> <Tip text={all}><button type="button" className="metrics-more-chip" aria-label={all}>{t('metrics.device.sharedWithMore', undefined, { count: sharers.length - 1 })}</button></Tip></>}
  </small>;
}

function ItemOverrideForm({ t, item, busy, cancel, save }: { t: UiText; item: DeviceMetricItem; busy: boolean; cancel: () => void; save: (body: ItemOverridePatch) => void }) {
  const [form, setForm] = useState({ enabled: item.enabled, intervalMinutes: item.intervalMinutes });
  const mark = (field: string) => item.overriddenFields.includes(field) ? <OverrideMark t={t} /> : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body: ItemOverridePatch = {};
    if (form.enabled !== item.enabled) body.enabled = form.enabled;
    if (form.intervalMinutes !== item.intervalMinutes) body.intervalMinutes = form.intervalMinutes;
    if (Object.keys(body).length) save(body); else cancel();
  };
  return <form className="metrics-entry-form metrics-override-form" onSubmit={submit} aria-label={t('metrics.device.itemOverrideNamed', undefined, { name: item.name })}>
    <p className="panel-description">{t('metrics.device.overrideHelp')}</p>
    <div className="snmp-form-grid">
      <label><span>{t('metrics.col.interval')} {mark('intervalMinutes')}</span>{itemSharers(item).length > 0 && item.templateName && <small className="metrics-field-hint">{t('metrics.device.intervalSetByHint', undefined, { name: item.templateName })}</small>}<select value={form.intervalMinutes} onChange={(event) => setForm({ ...form, intervalMinutes: Number(event.target.value) })}>{METRIC_INTERVALS.map((value) => <option key={value} value={value}>{formatInterval(value)}</option>)}</select></label>
      <label className="metrics-check"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /><span>{t('metrics.field.enabled')} {mark('enabled')}</span></label>
    </div>
    <div className="modal-actions"><button type="button" className="secondary-button" onClick={cancel}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary" disabled={busy}><Check size={14} /> {t('metrics.device.saveOverride')}</button></div>
  </form>;
}

function OverrideMark({ t }: { t: UiText }) {
  return <span className="metrics-override-mark" title={t('metrics.device.overriddenHint')}>{t('metrics.device.overridden')}</span>;
}

function StateCard({ t, tone, icon, title, count, text, examples }: { t: UiText; tone: 'blue' | 'amber' | 'red'; icon: ReactNode; title: string; count: number; text: string; examples: string[] }) {
  return <article className="metrics-state-card" data-tone={tone}><header>{icon}<strong>{title}</strong><span className="metrics-state-count" aria-label={t('metrics.device.card.count', undefined, { count })}>{count}</span></header><p>{text}</p>{examples.length > 0 && <ul>{examples.map((example, index) => <li key={index}>{example}</li>)}</ul>}</article>;
}

function ruleState(t: UiText, rule: DeviceMetricRule) {
  const problems = rule.states.filter((state) => state.state === 'PROBLEM').length;
  const noData = rule.states.filter((state) => state.state === 'NO_DATA').length;
  if (!rule.enabled) return <StateBadge>{t('metrics.ruleState.disabled')}</StateBadge>;
  if (problems) return <StateBadge variant="excluded">{t('metrics.ruleState.problem', undefined, { count: problems })}</StateBadge>;
  if (noData) return <StateBadge variant="reserved">{t('metrics.ruleState.noData', undefined, { count: noData })}</StateBadge>;
  if (rule.states.length) return <StateBadge variant="occupied">{t('metrics.ruleState.ok')}</StateBadge>;
  return <StateBadge variant="pending">{t('metrics.ruleState.pending')}</StateBadge>;
}

function RuleRow({ t, rule, item, canOperate, editing, busy, edit, save }: { t: UiText; rule: DeviceMetricRule; item?: DeviceMetricItem; canOperate: boolean; editing: boolean; busy: boolean; edit: () => void; save: (body: RuleOverridePatch) => void }) {
  const overridden = rule.overriddenFields.length > 0;
  return <>
    <tr className={editing ? 'is-selected' : ''}>
      <td data-label={t('metrics.col.rule')}><strong>{rule.name}</strong><small>{item?.name ?? rule.itemKey}</small></td>
      <td data-label={t('metrics.col.condition')} className="mono">{ruleCondition(rule)}{rule.recoveryOperator && rule.recoveryThreshold != null && <small>{t('metrics.device.recoversAt', undefined, { condition: `${OPERATOR_SYMBOL[rule.recoveryOperator]} ${rule.recoveryThreshold}` })}</small>}{rule.noDataMinutes ? <small>{t('metrics.editor.noDataAfter', undefined, { duration: formatInterval(rule.noDataMinutes) })}</small> : null}</td>
      <td data-label={t('metrics.col.severity')}><SeverityBadge t={t} severity={rule.severity} /></td>
      <td data-label={t('metrics.col.state')}>{ruleState(t, rule)}</td>
      <td data-label={t('metrics.col.enabled')}>{rule.enabled ? t('metrics.on') : t('metrics.off')}{overridden && <OverrideMark t={t} />}</td>
      {canOperate && <td className="table-actions"><span className="button-row metrics-row-actions"><button type="button" className="secondary-button" aria-expanded={editing} aria-label={t('metrics.device.overrideNamed', undefined, { name: rule.name })} onClick={edit}><Pencil size={13} /> {t('metrics.device.override')}</button>{overridden && <button type="button" className="secondary-button" disabled={busy} aria-label={t('metrics.device.resetNamed', undefined, { name: rule.name })} onClick={() => save({ reset: rule.overriddenFields as RuleOverrideField[] })}><RotateCcw size={13} /> {t('metrics.device.reset')}</button>}</span></td>}
    </tr>
    {editing && <tr className="metrics-override-row"><td colSpan={6}><RuleOverrideForm t={t} rule={rule} unit={item?.unit ?? ''} busy={busy} cancel={edit} save={save} /></td></tr>}
  </>;
}

const num = (value: string) => value === '' ? null : Number(value);

function RuleOverrideForm({ t, rule, unit, busy, cancel, save }: { t: UiText; rule: DeviceMetricRule; unit: string; busy: boolean; cancel: () => void; save: (body: RuleOverridePatch) => void }) {
  const [form, setForm] = useState({ enabled: rule.enabled, threshold: rule.threshold, recoveryThreshold: rule.recoveryThreshold, severity: rule.severity, windowMinutes: rule.windowMinutes, noDataMinutes: rule.noDataMinutes });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body: RuleOverridePatch = {};
    if (form.enabled !== rule.enabled) body.enabled = form.enabled;
    if (form.threshold !== rule.threshold && rule.operator) body.threshold = form.threshold;
    if (form.recoveryThreshold !== rule.recoveryThreshold && rule.recoveryOperator) body.recoveryThreshold = form.recoveryThreshold;
    if (form.severity !== rule.severity) body.severity = form.severity;
    if (form.windowMinutes !== rule.windowMinutes && rule.function !== 'LAST') body.windowMinutes = form.windowMinutes;
    if (form.noDataMinutes !== rule.noDataMinutes) body.noDataMinutes = form.noDataMinutes;
    if (Object.keys(body).length) save(body); else cancel();
  };
  const mark = (field: string) => rule.overriddenFields.includes(field) ? <OverrideMark t={t} /> : null;
  return <form className="metrics-entry-form metrics-override-form" onSubmit={submit} aria-label={t('metrics.device.overrideNamed', undefined, { name: rule.name })}>
    <p className="panel-description">{t('metrics.device.overrideHelp')}</p>
    <div className="snmp-form-grid">
      {rule.operator && <label><span>{t('metrics.field.threshold')} ({OPERATOR_SYMBOL[rule.operator]}{unit ? ` ${unit}` : ''}) {mark('threshold')}</span><input type="number" step="any" value={form.threshold ?? ''} onChange={(event) => setForm({ ...form, threshold: num(event.target.value) })} /></label>}
      {rule.recoveryOperator && <label><span>{t('metrics.field.recoveryThreshold')} {mark('recoveryThreshold')}</span><input type="number" step="any" value={form.recoveryThreshold ?? ''} onChange={(event) => setForm({ ...form, recoveryThreshold: num(event.target.value) })} /></label>}
      <label><span>{t('metrics.field.severity')} {mark('severity')}</span><select value={form.severity} onChange={(event) => setForm({ ...form, severity: event.target.value as typeof form.severity })}>{METRIC_SEVERITIES.map((value) => <option key={value} value={value}>{t(`metrics.severity.${value}`)}</option>)}</select></label>
      {rule.function !== 'LAST' && <label><span>{t('metrics.field.window')} {mark('windowMinutes')}</span><input type="number" min={1} max={METRIC_LIMITS.windowMinutesMax} value={form.windowMinutes} onChange={(event) => setForm({ ...form, windowMinutes: Number(event.target.value) })} /></label>}
      <label><span>{t('metrics.field.noData')} {mark('noDataMinutes')}</span><input type="number" min={METRIC_LIMITS.noDataMin} max={METRIC_LIMITS.noDataMax} value={form.noDataMinutes ?? ''} placeholder={t('metrics.field.off')} onChange={(event) => setForm({ ...form, noDataMinutes: num(event.target.value) })} /></label>
      <label className="metrics-check"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /><span>{t('metrics.field.enabled')} {mark('enabled')}</span></label>
    </div>
    <div className="modal-actions"><button type="button" className="secondary-button" onClick={cancel}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary" disabled={busy}><Check size={14} /> {t('metrics.device.saveOverride')}</button></div>
  </form>;
}
