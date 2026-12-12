'use client';

import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, BarChart3, Check, CircleSlash, Link2, Pencil, RotateCcw, Unlink, X } from 'lucide-react';
import { PageToolbarPortal } from '@/components/layout/app-shell';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useUiText, type UiText } from '@/components/ui/use-ui-text';
import { formatDateTime } from '@/lib/format/date';
import {
  getDeviceMetrics, getMetricHistory, linkMetricTemplate, listMetricTemplates, METRIC_INTERVALS, METRIC_SEVERITIES, metricsKeys, patchItemOverride, patchRuleOverride, unlinkMetricTemplate,
  type DeviceMetricItem, type DeviceMetricRule, type DeviceMetrics, type RuleOverrideField, type RuleOverridePatch,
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

/** SNMP › Equipment › Metrics: linked templates, items and rules with per-device overrides, history chart and item-state cards. */
export function DeviceMetricsPanel({ deviceId, deviceName, canOperate }: { deviceId: string; deviceName: string; canOperate: boolean }) {
  const t = useUiText();
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirm();
  const { data: metrics, isLoading, isError, error } = useQuery({ queryKey: metricsKeys.device(deviceId), queryFn: () => getDeviceMetrics(deviceId), retry: false, refetchInterval: 60_000 });
  const { data: templates } = useQuery({ queryKey: metricsKeys.templates, queryFn: listMetricTemplates, enabled: canOperate });
  const [chosenTemplate, setChosenTemplate] = useState('');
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
  const itemPatch = useMutation({ mutationFn: ({ key, body }: { key: string; body: Parameters<typeof patchItemOverride>[2] }) => patchItemOverride(deviceId, key, body), onSuccess: (value) => { setData(value); done(t('metrics.device.overrideSaved')); }, onError: failed });
  const rulePatch = useMutation({ mutationFn: ({ key, body }: { key: string; body: RuleOverridePatch }) => patchRuleOverride(deviceId, key, body), onSuccess: (value) => { setData(value); setEditRule(null); done(t('metrics.device.overrideSaved')); }, onError: failed });
  const refreshAll = () => { void queryClient.invalidateQueries({ queryKey: metricsKeys.device(deviceId) }); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); };
  const link = useMutation({
    mutationFn: (templateId: string) => linkMetricTemplate(templateId, [deviceId]),
    onSuccess: (result) => { const row = result.results[0]; if (row?.status === 'FAILED') failed({ code: row.code }); else { setChosenTemplate(''); done(t('metrics.device.linked')); } refreshAll(); },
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
  const linkReason = !metrics ? undefined : !metrics.eligible ? t('metrics.device.notEligible') : !metrics.snmpConfigured ? t('metrics.device.snmpNotConfigured') : !available.length ? t('metrics.device.allLinked') : !chosenTemplate ? t('metrics.device.chooseTemplate') : undefined;
  const pickRange = (value: Range, hours: number) => { setRange(value); if (value !== 'custom') setSpan(rangeWindow(hours)); };
  const applyCustom = (event: FormEvent) => { event.preventDefault(); const from = new Date(custom.from), to = new Date(custom.to); if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) setSpan({ from: from.toISOString(), to: to.toISOString() }); };
  const askUnlink = async (templateId: string, name: string) => {
    if (await confirm({ title: t('metrics.unlink.title'), message: t('metrics.unlink.message', undefined, { template: name, device: deviceName }), confirmLabel: t('metrics.unlink.confirm'), destructive: true })) unlink.mutate(templateId);
  };
  const resetItem = async (item: DeviceMetricItem) => {
    if (await confirm({ title: t('metrics.device.resetTitle'), message: t('metrics.device.resetMessage', undefined, { name: item.name }), confirmLabel: t('metrics.device.reset') })) itemPatch.mutate({ key: item.key, body: { reset: item.overriddenFields as Array<'enabled' | 'intervalMinutes'> } });
  };

  const linkControl = canOperate && metrics ? <PageToolbarPortal>
    <div className="metrics-joined-control" role="group" aria-label={t('metrics.device.linkTemplate')}>
      <label className="metrics-sr-only" htmlFor="metrics-link-template">{t('metrics.device.templateToLink')}</label>
      <select id="metrics-link-template" className="context-toolbar-selector" value={chosenTemplate} disabled={!metrics.eligible || !available.length} onChange={(event) => setChosenTemplate(event.target.value)}>
        <option value="">{available.length ? t('metrics.device.chooseTemplateOption') : t('metrics.device.allLinked')}</option>
        {available.map((template) => <option key={template.id} value={template.id}>{template.name} · v{template.currentVersion}</option>)}
      </select>
      <button type="button" className="metrics-joined-action" aria-disabled={linkReason || link.isPending ? 'true' : undefined} aria-describedby={linkReason ? 'metrics-link-reason' : undefined} title={linkReason} onClick={() => { if (!linkReason && !link.isPending) link.mutate(chosenTemplate); }}><Link2 size={14} aria-hidden="true" /><span className="metrics-sr-only">{t('metrics.device.link')}</span></button>
      {linkReason && <span id="metrics-link-reason" className="metrics-sr-only">{linkReason}</span>}
    </div>
  </PageToolbarPortal> : null;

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

  return <section className="metrics-panel metrics-device" aria-label={t('metrics.device.title')}>
    {linkControl}
    {!metrics.snmpConfigured && <p className="ipam-scope-note" role="note">{t('metrics.device.snmpNotConfiguredNote')}</p>}
    {!canOperate && <p className="ipam-scope-note" role="note">{t('metrics.device.readOnlyNote')}</p>}
    {notice && <div className="ipam-alert" role="status"><Check size={15} />{notice}</div>}
    {actionError != null && <div className="ipam-alert error" role="alert"><X size={15} /><span>{metricErrorMessage(t, actionError, (actionError as { code?: string }).code)}{fieldErrors.length > 0 && <ul className="metrics-field-errors">{fieldErrors.map((entry, index) => <li key={index}>{entry.path}: {fieldErrorText(t, entry)}</li>)}</ul>}</span></div>}

    <div className="metrics-linked">
      <h2>{t('metrics.device.linkedTemplates')}</h2>
      {!metrics.links.length ? <p className="panel-description">{canOperate ? t('metrics.device.noLinksOperator') : t('metrics.device.noLinks')}</p>
        : <ul className="metrics-chip-list">{metrics.links.map((entry) => <li key={entry.templateId} className="metrics-template-chip"><strong>{entry.templateName}</strong><span className="metrics-version-badge">v{entry.appliedVersion}</span>{entry.outdated && <StateBadge variant="reserved" title={t('metrics.device.outdatedHint')}>{t('metrics.device.newerVersion', undefined, { version: entry.currentVersion })}</StateBadge>}{entry.lastErrorCode && <StateBadge variant="excluded">{metricErrorMessage(t, null, entry.lastErrorCode)}</StateBadge>}{canOperate && <button type="button" className="icon-button subtle" aria-label={t('metrics.unlink.namedTemplate', undefined, { name: entry.templateName })} title={t('metrics.unlink.action')} onClick={() => void askUnlink(entry.templateId, entry.templateName)}><Unlink size={13} /></button>}</li>)}</ul>}
    </div>

    <div className="metrics-state-cards">
      <StateCard t={t} tone="blue" icon={<Check size={16} />} title={t('metrics.device.card.measuredZero')} count={zero.length} text={t('metrics.device.card.measuredZeroText')} examples={zero.slice(0, 3).map(({ item, entry }) => `${item.name}${entry.label ? ` · ${entry.label}` : ''}: ${formatMetricValue(0, item.unit)}`)} />
      <StateCard t={t} tone="amber" icon={<CircleSlash size={16} />} title={t('metrics.device.card.noData')} count={noData.length} text={t('metrics.device.card.noDataText')} examples={noData.slice(0, 3).map((item) => `${item.name} · ${item.lastPolledAt ? t('metrics.device.lastPolled', undefined, { time: formatDateTime(item.lastPolledAt) }) : t('metrics.itemStatus.PENDING')}`)} />
      <StateCard t={t} tone="red" icon={<AlertTriangle size={16} />} title={t('metrics.device.card.error')} count={errored.length} text={t('metrics.device.card.errorText')} examples={errored.slice(0, 3).map(({ item, entry }) => `${item.name}${entry.label ? ` · ${entry.label}` : ''}: ${entry.lastOutcome ? t(`metrics.outcome.${entry.lastOutcome}`) : '—'}`)} />
    </div>

    <h2 className="metrics-section-title">{t('metrics.device.items')}</h2>
    {!items.length ? <div className="empty-context"><BarChart3 size={22} /><strong>{t('metrics.device.noItems')}</strong><span>{canOperate ? t('metrics.device.noItemsHint') : ''}</span></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
      <thead><tr><th scope="col">{t('metrics.col.item')}</th><th scope="col">{t('metrics.col.lastValue')}</th><th scope="col">{t('metrics.col.interval')}</th><th scope="col">{t('metrics.col.status')}</th><th scope="col">{t('metrics.col.enabled')}</th><th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th></tr></thead>
      <tbody>{items.map((item) => {
        const overridden = (field: string) => item.overriddenFields.includes(field);
        const single = !item.perInterface ? item.instances[0] : undefined;
        return <tr key={item.id} className={selectedItem?.id === item.id ? 'is-selected' : ''}>
          <td data-label={t('metrics.col.item')}><strong>{item.name}</strong><small className="mono">{item.key}{item.templateName ? ` · ${item.templateName}` : ''}</small></td>
          <td data-label={t('metrics.col.lastValue')} className="mono">{item.perInterface ? t('metrics.device.instances', undefined, { count: item.instances.length, ok: item.instances.filter((entry) => entry.status === 'OK').length }) : formatMetricValue(single?.value, item.unit)}{single?.lastObservedAt && <small>{formatDateTime(single.lastObservedAt)}</small>}</td>
          <td data-label={t('metrics.col.interval')}>{canOperate ? <select className="metrics-inline-select" aria-label={t('metrics.device.intervalFor', undefined, { name: item.name })} value={item.intervalMinutes} disabled={itemPatch.isPending} onChange={(event) => itemPatch.mutate({ key: item.key, body: { intervalMinutes: Number(event.target.value) } })}>{METRIC_INTERVALS.map((value) => <option key={value} value={value}>{formatInterval(value)}</option>)}</select> : <span className="mono">{formatInterval(item.intervalMinutes)}</span>}{overridden('intervalMinutes') && <OverrideMark t={t} />}</td>
          <td data-label={t('metrics.col.status')}><StateBadge variant={ITEM_STATUS_VARIANT[item.status]}>{t(`metrics.itemStatus.${item.status}`)}</StateBadge></td>
          <td data-label={t('metrics.col.enabled')}>{canOperate ? <label className="metrics-toggle"><input type="checkbox" checked={item.enabled} disabled={itemPatch.isPending} onChange={(event) => itemPatch.mutate({ key: item.key, body: { enabled: event.target.checked } })} /><span>{item.enabled ? t('metrics.on') : t('metrics.off')}</span><span className="metrics-sr-only">{item.name}</span></label> : item.enabled ? t('metrics.on') : t('metrics.off')}{overridden('enabled') && <OverrideMark t={t} />}</td>
          <td className="table-actions"><span className="button-row metrics-row-actions"><button type="button" className="secondary-button" aria-pressed={selectedItem?.id === item.id} aria-label={t('metrics.device.chartNamed', undefined, { name: item.name })} onClick={() => setChartItem(item.id)}><BarChart3 size={13} /> {t('metrics.device.chart')}</button>{canOperate && item.overriddenFields.length > 0 && <button type="button" className="secondary-button" aria-label={t('metrics.device.resetNamed', undefined, { name: item.name })} onClick={() => void resetItem(item)}><RotateCcw size={13} /> {t('metrics.device.reset')}</button>}</span></td>
        </tr>;
      })}</tbody>
    </table></div>}

    {selectedItem && <div className="metrics-history-card">
      <div className="metrics-history-head">
        <h2>{t('metrics.device.history', undefined, { name: selectedItem.name })}</h2>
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
    {confirmDialog}
  </section>;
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
      {rule.function !== 'LAST' && <label><span>{t('metrics.field.window')} {mark('windowMinutes')}</span><input type="number" min={1} max={1440} value={form.windowMinutes} onChange={(event) => setForm({ ...form, windowMinutes: Number(event.target.value) })} /></label>}
      <label><span>{t('metrics.field.noData')} {mark('noDataMinutes')}</span><input type="number" min={5} max={10080} value={form.noDataMinutes ?? ''} placeholder={t('metrics.field.off')} onChange={(event) => setForm({ ...form, noDataMinutes: num(event.target.value) })} /></label>
      <label className="metrics-check"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /><span>{t('metrics.field.enabled')} {mark('enabled')}</span></label>
    </div>
    <div className="modal-actions"><button type="button" className="secondary-button" onClick={cancel}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary" disabled={busy}><Check size={14} /> {t('metrics.device.saveOverride')}</button></div>
  </form>;
}
