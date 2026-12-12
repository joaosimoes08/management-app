'use client';

import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, Copy, Link2, Pencil, Plus, RotateCcw, Save, Send, Trash2, Unlink, X } from 'lucide-react';
import { PageToolbarPortal } from '@/components/layout/app-shell';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useUiText, type UiText } from '@/components/ui/use-ui-text';
import { formatDateTime } from '@/lib/format/date';
import type { DevicePickerOption } from '../health/device-picker';
import {
  createMetricTemplate, getMetricTemplate, METRIC_FUNCTIONS, METRIC_INTERVALS, METRIC_LIMITS, METRIC_OPERATORS, METRIC_SEVERITIES, METRIC_UNITS, METRIC_VALUE_TYPES,
  metricsKeys, unlinkMetricTemplate, updateMetricTemplate, type FieldError, type MetricItemDefinition, type MetricRuleDefinition, type MetricTemplate, type TemplateDefinition,
} from './metrics-api';
import { fieldErrorText, formatInterval, metricErrorCode, metricErrorMessage, metricFieldErrors, OPERATOR_SYMBOL, SeverityBadge, StateBadge } from './metrics-shared';
import { ApplyDialog, CloneDialog } from './template-dialogs';
import { PropagateDialog } from './propagate-dialog';

type Draft = { name: string; description: string; definition: TemplateDefinition };
type Tab = 'items' | 'rules' | 'links' | 'versions';
const blank: Draft = { name: '', description: '', definition: { items: [], rules: [] } };
const toDraft = (template: MetricTemplate): Draft => ({ name: template.name, description: template.description ?? '', definition: template.definition });
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const newItem = (): MetricItemDefinition => ({ key: '', name: '', oid: '', valueType: 'GAUGE', unit: '', intervalMinutes: 5, retentionDays: METRIC_LIMITS.retentionDefault, perInterface: false, enabled: true });
const newRule = (itemKey: string): MetricRuleDefinition => ({ key: '', name: '', itemKey, function: 'LAST', operator: 'GT', threshold: 0, severity: 'WARNING', enabled: true });

/** "AVG(15 min) > 80" — the condition of a rule, symbols only, the same in every language. */
export function ruleCondition(rule: Pick<MetricRuleDefinition, 'function' | 'windowMinutes' | 'operator' | 'threshold'>): string {
  if (!rule.operator || rule.threshold == null) return '—';
  const fn = rule.function === 'LAST' ? 'LAST' : `${rule.function}(${formatInterval(rule.windowMinutes ?? 5)})`;
  return `${fn} ${OPERATOR_SYMBOL[rule.operator]} ${rule.threshold}`;
}

/** Which entry and field a server path such as `rules[2].threshold` points at. */
function parsePath(path: string): { list: 'items' | 'rules' | null; index: number; field: string } {
  const match = /^(items|rules)(?:\[(\d+)\])?(?:\.(\w+))?$/.exec(path);
  return match ? { list: match[1] as 'items' | 'rules', index: match[2] ? Number(match[2]) : -1, field: match[3] ?? '' } : { list: null, index: -1, field: path };
}

export interface TemplateEditorProps { templateId: string | null; canWrite: boolean; canOperate: boolean; devices: DevicePickerOption[]; onBack: () => void; onOpen: (id: string) => void; openDevice?: (deviceId: string) => void }

/** SNMP › Templates › one template: header fields, Items / Rules / Linked devices / Versions. Saving makes a new version (expectedVersion guards concurrent edits). */
export function TemplateEditor({ templateId, canWrite, canOperate, devices, onBack, onOpen, openDevice }: TemplateEditorProps) {
  const t = useUiText();
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirm();
  const { data: template, isLoading, isError, error: loadError, refetch } = useQuery({ queryKey: metricsKeys.template(templateId ?? 'new'), queryFn: () => getMetricTemplate(templateId!), enabled: Boolean(templateId) });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [changeNote, setChangeNote] = useState('');
  const [tab, setTab] = useState<Tab>('items');
  const [editItem, setEditItem] = useState<number | 'new' | null>(null);
  const [editRule, setEditRule] = useState<number | 'new' | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const [propagating, setPropagating] = useState<number | null>(null);
  const [cloning, setCloning] = useState(false);
  const [linking, setLinking] = useState(false);
  const base = template ? toDraft(template) : blank;
  const current = draft ?? base;
  const dirty = draft !== null && !sameJson(draft, base);
  const isNew = !templateId;
  const readOnly = !canWrite || Boolean(template?.builtIn);
  /** The version and revision the draft was started from: saves send these as expectedVersion / expectedRevision even if the template is refetched mid-edit. */
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [draftRevision, setDraftRevision] = useState<number | null>(null);
  const update = (patch: Partial<Draft>) => { if (draft === null) { setDraftVersion(template?.currentVersion ?? null); setDraftRevision(template?.revision ?? null); } setDraft({ ...current, ...patch }); };
  const updateDefinition = (patch: Partial<TemplateDefinition>) => update({ definition: { ...current.definition, ...patch } });
  const fieldErrors = useMemo(() => metricFieldErrors(saveError), [saveError]);
  const errorsFor = (list: 'items' | 'rules', index: number) => fieldErrors.filter((error) => { const at = parsePath(error.path); return at.list === list && at.index === index; });
  const listErrors = (list: 'items' | 'rules') => fieldErrors.filter((error) => parsePath(error.path).list === list);
  const conflict = metricErrorCode(saveError) === 'METRIC_TEMPLATE_VERSION_CONFLICT';

  const save = useMutation({
    mutationFn: async () => {
      const body = { name: current.name.trim(), description: current.description.trim() || undefined, changeNote: changeNote.trim() || undefined };
      if (isNew) return createMetricTemplate({ ...body, definition: current.definition });
      return updateMetricTemplate(template!.id, { expectedVersion: draftVersion ?? template!.currentVersion, expectedRevision: draftRevision ?? template!.revision, ...body, definition: sameJson(current.definition, base.definition) ? undefined : current.definition });
    },
    onSuccess: (saved) => {
      setSaveError(null);
      void queryClient.invalidateQueries({ queryKey: metricsKeys.templates });
      if (isNew) { onOpen(saved.id); return; }
      const newVersion = saved.currentVersion > (template?.currentVersion ?? 0);
      queryClient.setQueryData(metricsKeys.template(saved.id), saved);
      setDraft(null); setDraftVersion(null); setDraftRevision(null); setChangeNote(''); setEditItem(null); setEditRule(null);
      setNotice(newVersion ? t('metrics.editor.savedVersion', undefined, { version: saved.currentVersion }) : t('metrics.editor.saved'));
      if (newVersion && canWrite && saved.links.some((link) => link.appliedVersion < saved.currentVersion)) setPropagating(saved.currentVersion);
    },
    onError: (failure) => { setNotice(''); setSaveError(failure); },
  });
  const unlink = useMutation({
    mutationFn: (deviceId: string) => unlinkMetricTemplate(template!.id, deviceId),
    onSuccess: () => { setNotice(t('metrics.editor.unlinked')); void refetch(); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); },
    onError: (failure) => { setNotice(''); setSaveError(failure); },
  });

  const discard = async () => {
    if (!dirty) return;
    if (await confirm({ title: t('metrics.editor.discardTitle'), message: t('metrics.editor.discardMessage'), confirmLabel: t('metrics.editor.discard'), destructive: true })) { setDraft(null); setDraftVersion(null); setDraftRevision(null); setSaveError(null); setEditItem(null); setEditRule(null); }
  };
  const back = async () => {
    if (dirty && !(await confirm({ title: t('metrics.editor.leaveTitle'), message: t('metrics.editor.discardMessage'), confirmLabel: t('metrics.editor.leave'), destructive: true }))) return;
    onBack();
  };
  /** Version conflict: the typed draft stays until the user explicitly chooses to load the latest version. */
  const keepEditing = () => setSaveError(null);
  const loadLatest = async () => {
    if (dirty && !(await confirm({ title: t('metrics.editor.conflict.loadTitle'), message: t('metrics.editor.conflict.loadMessage'), confirmLabel: t('metrics.editor.conflict.loadLatest'), destructive: true }))) return;
    setSaveError(null); setDraft(null); setDraftVersion(null); setDraftRevision(null); setEditItem(null); setEditRule(null); await refetch(); setNotice(t('metrics.editor.reloaded'));
  };
  const askUnlink = async (deviceId: string, name: string) => {
    if (await confirm({ title: t('metrics.unlink.title'), message: t('metrics.unlink.message', undefined, { template: current.name, device: name }), confirmLabel: t('metrics.unlink.confirm'), destructive: true })) unlink.mutate(deviceId);
  };
  const removeItem = async (index: number) => {
    const item = current.definition.items[index];
    const used = current.definition.rules.filter((rule) => rule.itemKey === item.key).length;
    if (!(await confirm({ title: t('metrics.editor.removeItemTitle'), message: used ? t('metrics.editor.removeItemWithRules', undefined, { name: item.name || item.key, count: used }) : t('metrics.editor.removeItemMessage', undefined, { name: item.name || item.key }), confirmLabel: t('metrics.action.remove'), destructive: true }))) return;
    updateDefinition({ items: current.definition.items.filter((_, i) => i !== index), rules: current.definition.rules.filter((rule) => rule.itemKey !== item.key) });
    setEditItem(null);
  };
  const removeRule = async (index: number) => {
    const rule = current.definition.rules[index];
    if (!(await confirm({ title: t('metrics.editor.removeRuleTitle'), message: t('metrics.editor.removeRuleMessage', undefined, { name: rule.name || rule.key }), confirmLabel: t('metrics.action.remove'), destructive: true }))) return;
    updateDefinition({ rules: current.definition.rules.filter((_, i) => i !== index) });
    setEditRule(null);
  };

  if (!isNew && isLoading) return <div className="empty-context" role="status"><strong>{t('metrics.editor.loading')}</strong></div>;
  if (!isNew && (isError || !template)) return <><PageToolbarPortal><div className="metrics-toolbar"><button type="button" className="topbar-action secondary-button snmp-action-button" onClick={onBack}><ArrowLeft size={14} /> {t('metrics.editor.allTemplates')}</button></div></PageToolbarPortal><div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, loadError)}</div></>;

  const nextVersion = isNew ? 1 : template!.currentVersion + (sameJson(current.definition, base.definition) ? 0 : 1);
  const canSave = !readOnly && (isNew ? Boolean(current.name.trim()) : dirty) && !save.isPending;
  const saveReason = readOnly ? undefined : isNew && !current.name.trim() ? t('metrics.editor.nameRequired') : !isNew && !dirty ? t('metrics.editor.noChanges') : undefined;
  const addItemReason = current.definition.items.length >= METRIC_LIMITS.itemsPerTemplate ? t('metrics.editor.itemLimit', undefined, { count: METRIC_LIMITS.itemsPerTemplate }) : undefined;
  const addRuleReason = !current.definition.items.length ? t('metrics.editor.addItemFirst') : current.definition.rules.length >= METRIC_LIMITS.rulesPerTemplate ? t('metrics.editor.ruleLimit', undefined, { count: METRIC_LIMITS.rulesPerTemplate }) : undefined;
  const outdated = template?.links.filter((link) => link.appliedVersion < template.currentVersion) ?? [];
  const tabs: Array<[Tab, number | null, number]> = [['items', current.definition.items.length, listErrors('items').length], ['rules', current.definition.rules.length, listErrors('rules').length], ...(isNew ? [] : [['links', template!.links.length, 0], ['versions', template!.versions.length, 0]] as Array<[Tab, number, number]>)];

  return <>
    <PageToolbarPortal><div className="metrics-toolbar">
      <button type="button" className="topbar-action secondary-button snmp-action-button" onClick={() => void back()}><ArrowLeft size={14} /> {t('metrics.editor.allTemplates')}</button>
      {!readOnly && <button type="button" className="topbar-action secondary-button snmp-action-button" disabled={!dirty} aria-describedby={!dirty ? 'metrics-discard-reason' : undefined} onClick={() => void discard()}><RotateCcw size={14} /> {t('metrics.editor.discard')}</button>}
      {!readOnly && <button type="button" className="topbar-action primary-button snmp-action-button metrics-primary" disabled={!canSave} aria-describedby={saveReason ? 'metrics-save-reason' : undefined} onClick={() => save.mutate()}><Save size={14} /> {isNew ? t('metrics.editor.create') : t('metrics.editor.saveVersion', undefined, { version: nextVersion })}</button>}
      {!isNew && canOperate && <button type="button" className="topbar-action secondary-button snmp-action-button" onClick={() => setLinking(true)}><Link2 size={14} aria-hidden="true" /> {t('metrics.editor.linkDevices')}</button>}
      {readOnly && canWrite && template?.builtIn && <button type="button" className="topbar-action primary-button snmp-action-button metrics-primary" onClick={() => setCloning(true)}><Copy size={14} /> {t('metrics.action.clone')}</button>}
    </div></PageToolbarPortal>
    {saveReason && <span id="metrics-save-reason" className="metrics-sr-only">{saveReason}</span>}
    {!readOnly && !dirty && <span id="metrics-discard-reason" className="metrics-sr-only">{t('metrics.editor.noChanges')}</span>}
    <section className="metrics-panel metrics-editor" aria-labelledby="metric-template-editor-heading">
      <div className="panel-heading"><div>
        <h2 id="metric-template-editor-heading">{isNew ? t('metrics.editor.newTitle') : current.name || template!.name}</h2>
        <div className="metrics-badges">
          {!isNew && (template!.builtIn ? <StateBadge variant="inherited">{t('metrics.templates.builtIn')}</StateBadge> : <StateBadge variant="free">{t('metrics.templates.custom')}</StateBadge>)}
          {!isNew && <span className="metrics-version-badge">v{template!.currentVersion}</span>}
          {dirty && <StateBadge variant="pending">{t('metrics.editor.unsaved')}</StateBadge>}
          {outdated.length > 0 && <StateBadge variant="reserved">{t('metrics.editor.notPropagated', undefined, { count: outdated.length, version: template!.currentVersion })}</StateBadge>}
        </div>
      </div></div>
      {readOnly && <p className="ipam-scope-note" role="note">{template?.builtIn ? (canWrite ? t('metrics.editor.builtInNote') : t('metrics.editor.builtInNoteReadOnly')) : t('metrics.editor.readOnlyNote')}</p>}
      {notice && <div className="ipam-alert" role="status"><Check size={15} />{notice}</div>}
      {conflict ? <div className="ipam-alert error metrics-conflict" role="alert" aria-labelledby="metrics-conflict-title" aria-describedby="metrics-conflict-detail"><X size={15} /><span className="metrics-conflict-text"><strong id="metrics-conflict-title">{t('metrics.editor.conflict.title')}</strong><span id="metrics-conflict-detail">{metricErrorMessage(t, saveError)} {t('metrics.editor.conflict.hint')}</span></span><span className="button-row metrics-conflict-actions"><button type="button" className="secondary-button" onClick={keepEditing}><Pencil size={13} /> {t('metrics.editor.conflict.keepEditing')}</button><button type="button" className="secondary-button" onClick={() => void loadLatest()}><RotateCcw size={13} /> {t('metrics.editor.conflict.loadLatest')}</button></span></div>
        : saveError ? <div className="ipam-alert error" role="alert"><X size={15} /><span>{metricErrorMessage(t, saveError)}{fieldErrors.length > 0 && <ul className="metrics-field-errors">{fieldErrors.slice(0, 8).map((error, index) => <li key={index}>{describePath(t, current.definition, error)}: {fieldErrorText(t, error)}</li>)}</ul>}</span></div> : null}
      {outdated.length > 0 && canWrite && !dirty && <div className="metrics-callout" role="note"><span>{t('metrics.editor.outdatedCallout', undefined, { count: outdated.length, version: template!.currentVersion })}</span><button type="button" className="primary-button metrics-primary" onClick={() => setPropagating(template!.currentVersion)}><Send size={13} /> {t('metrics.editor.reviewPropagate')}</button></div>}
      <div className="snmp-form-grid metrics-header-fields">
        <label><span>{t('metrics.editor.name')}</span><input value={current.name} maxLength={METRIC_LIMITS.nameMax} readOnly={readOnly} required onChange={(event) => update({ name: event.target.value })} aria-invalid={fieldErrors.some((error) => error.path === 'name') || undefined} /></label>
        <label className="metrics-span-2"><span>{t('metrics.editor.descriptionLabel')}</span><input value={current.description} maxLength={METRIC_LIMITS.descriptionMax} readOnly={readOnly} onChange={(event) => update({ description: event.target.value })} /></label>
        {!readOnly && <label className="metrics-span-3"><span>{t('metrics.editor.changeNote')}</span><input value={changeNote} maxLength={500} placeholder={t('metrics.editor.changeNoteHint')} onChange={(event) => setChangeNote(event.target.value)} /></label>}
      </div>
      <div className="device-editor-tabs metrics-tabs" role="tablist" aria-label={t('metrics.editor.sections')}>
        {tabs.map(([value, count, errors]) => <button key={value} type="button" role="tab" id={`metrics-tab-${value}`} aria-controls={`metrics-panel-${value}`} aria-selected={tab === value} className="device-editor-tab" onClick={() => setTab(value)}>{t(`metrics.editor.tab.${value}`)}{count != null && <span className="metrics-tab-count">{count}</span>}{errors > 0 && <span className="device-editor-tab-badge" aria-hidden="true">{errors}</span>}{errors > 0 && <span className="metrics-sr-only">{t('metrics.editor.tabErrors', undefined, { count: errors })}</span>}</button>)}
      </div>
      <div role="tabpanel" id={`metrics-panel-${tab}`} aria-labelledby={`metrics-tab-${tab}`} className="metrics-tabpanel">
        {tab === 'items' && <>
          {!current.definition.items.length ? <div className="empty-context"><strong>{t('metrics.editor.noItems')}</strong><span>{readOnly ? '' : t('metrics.editor.noItemsHint')}</span></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
            <thead><tr><th scope="col">{t('metrics.col.item')}</th><th scope="col">{t('metrics.col.oid')}</th><th scope="col">{t('metrics.col.valueType')}</th><th scope="col">{t('metrics.col.unit')}</th><th scope="col">{t('metrics.col.interval')}</th><th scope="col">{t('metrics.col.retention')}</th><th scope="col">{t('metrics.col.enabled')}</th>{!readOnly && <th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th>}</tr></thead>
            <tbody>{current.definition.items.map((item, index) => <tr key={`${item.key}-${index}`} aria-invalid={errorsFor('items', index).length > 0 || undefined} className={errorsFor('items', index).length ? 'has-error' : ''}>
              <td data-label={t('metrics.col.item')}><strong>{item.name || '—'}</strong><small className="mono">{item.key}{item.perInterface ? ` · ${t('metrics.editor.perInterface')}` : ''}</small></td>
              <td data-label={t('metrics.col.oid')} className="mono metrics-oid">{item.oid}</td>
              <td data-label={t('metrics.col.valueType')}>{t(`metrics.valueType.${item.valueType}`)}</td>
              <td data-label={t('metrics.col.unit')} className="mono">{item.unit || '—'}</td>
              <td data-label={t('metrics.col.interval')} className="mono">{formatInterval(item.intervalMinutes)}</td>
              <td data-label={t('metrics.col.retention')} className="mono">{t('metrics.days', undefined, { count: item.retentionDays ?? METRIC_LIMITS.retentionDefault })}</td>
              <td data-label={t('metrics.col.enabled')}>{item.enabled === false ? <StateBadge variant="excluded">{t('metrics.off')}</StateBadge> : <StateBadge variant="occupied">{t('metrics.on')}</StateBadge>}</td>
              {!readOnly && <td className="table-actions"><span className="button-row metrics-row-actions"><button type="button" className="secondary-button" aria-label={t('metrics.editor.editNamed', undefined, { name: item.name || item.key })} onClick={() => { setEditRule(null); setEditItem(index); }}><Pencil size={13} /> {t('metrics.action.edit')}</button><button type="button" className="secondary-button danger" aria-label={t('metrics.editor.removeNamed', undefined, { name: item.name || item.key })} onClick={() => void removeItem(index)}><Trash2 size={13} /></button></span></td>}
            </tr>)}</tbody>
          </table></div>}
          {(current.definition.unsupportedItems?.length ?? 0) > 0 && <div className="metrics-unsupported" role="note"><strong>{t('metrics.editor.unsupportedTitle')}</strong><ul>{current.definition.unsupportedItems!.map((item) => <li key={item.key}>{item.name} <span className="mono">{item.oid}</span> · {t(`metrics.unsupported.${item.reason}`)}</li>)}</ul></div>}
          {!readOnly && editItem === null && <button type="button" className="secondary-button metrics-add" disabled={Boolean(addItemReason)} aria-describedby={addItemReason ? 'metrics-add-item-reason' : undefined} onClick={() => { setEditRule(null); setEditItem('new'); }}><Plus size={14} aria-hidden="true" /> {t('metrics.editor.addItem')}</button>}
          {!readOnly && editItem === null && addItemReason && <p id="metrics-add-item-reason" className="metrics-field-hint">{addItemReason}</p>}
          {!readOnly && editItem !== null && <ItemForm t={t} key={String(editItem)} initial={editItem === 'new' ? newItem() : current.definition.items[editItem]} isNew={editItem === 'new'} errors={editItem === 'new' ? [] : errorsFor('items', editItem)} takenKeys={current.definition.items.filter((_, i) => i !== editItem).map((item) => item.key)} cancel={() => setEditItem(null)} apply={(item) => { const items = [...current.definition.items]; if (editItem === 'new') items.push(item); else items[editItem] = item; updateDefinition({ items }); setEditItem(null); }} />}
        </>}
        {tab === 'rules' && <>
          {!current.definition.rules.length ? <div className="empty-context"><strong>{t('metrics.editor.noRules')}</strong><span>{readOnly ? '' : t('metrics.editor.noRulesHint')}</span></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
            <thead><tr><th scope="col">{t('metrics.col.rule')}</th><th scope="col">{t('metrics.col.item')}</th><th scope="col">{t('metrics.col.condition')}</th><th scope="col">{t('metrics.col.recovery')}</th><th scope="col">{t('metrics.col.noData')}</th><th scope="col">{t('metrics.col.severity')}</th><th scope="col">{t('metrics.col.enabled')}</th>{!readOnly && <th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th>}</tr></thead>
            <tbody>{current.definition.rules.map((rule, index) => <tr key={`${rule.key}-${index}`} aria-invalid={errorsFor('rules', index).length > 0 || undefined} className={errorsFor('rules', index).length ? 'has-error' : ''}>
              <td data-label={t('metrics.col.rule')}><strong>{rule.name || '—'}</strong><small className="mono">{rule.key}</small></td>
              <td data-label={t('metrics.col.item')}>{current.definition.items.find((item) => item.key === rule.itemKey)?.name ?? <span className="mono">{rule.itemKey}</span>}</td>
              <td data-label={t('metrics.col.condition')} className="mono">{ruleCondition(rule)}</td>
              <td data-label={t('metrics.col.recovery')} className="mono">{rule.recoveryOperator && rule.recoveryThreshold != null ? `${OPERATOR_SYMBOL[rule.recoveryOperator]} ${rule.recoveryThreshold}` : '—'}</td>
              <td data-label={t('metrics.col.noData')} className="mono">{rule.noDataMinutes ? formatInterval(rule.noDataMinutes) : '—'}</td>
              <td data-label={t('metrics.col.severity')}><SeverityBadge t={t} severity={rule.severity} /></td>
              <td data-label={t('metrics.col.enabled')}>{rule.enabled === false ? <StateBadge variant="excluded">{t('metrics.off')}</StateBadge> : <StateBadge variant="occupied">{t('metrics.on')}</StateBadge>}</td>
              {!readOnly && <td className="table-actions"><span className="button-row metrics-row-actions"><button type="button" className="secondary-button" aria-label={t('metrics.editor.editNamed', undefined, { name: rule.name || rule.key })} onClick={() => { setEditItem(null); setEditRule(index); }}><Pencil size={13} /> {t('metrics.action.edit')}</button><button type="button" className="secondary-button danger" aria-label={t('metrics.editor.removeNamed', undefined, { name: rule.name || rule.key })} onClick={() => void removeRule(index)}><Trash2 size={13} /></button></span></td>}
            </tr>)}</tbody>
          </table></div>}
          {!readOnly && editRule === null && <button type="button" className="secondary-button metrics-add" disabled={Boolean(addRuleReason)} aria-describedby={addRuleReason ? 'metrics-add-rule-reason' : undefined} onClick={() => { setEditItem(null); setEditRule('new'); }}><Plus size={14} aria-hidden="true" /> {t('metrics.editor.addRule')}</button>}
          {!readOnly && editRule === null && addRuleReason && <p id="metrics-add-rule-reason" className="metrics-field-hint">{addRuleReason}</p>}
          {!readOnly && editRule !== null && <RuleForm t={t} key={String(editRule)} initial={editRule === 'new' ? newRule(current.definition.items[0]?.key ?? '') : current.definition.rules[editRule]} isNew={editRule === 'new'} items={current.definition.items} errors={editRule === 'new' ? [] : errorsFor('rules', editRule)} takenKeys={current.definition.rules.filter((_, i) => i !== editRule).map((rule) => rule.key)} cancel={() => setEditRule(null)} apply={(rule) => { const rules = [...current.definition.rules]; if (editRule === 'new') rules.push(rule); else rules[editRule] = rule; updateDefinition({ rules }); setEditRule(null); }} />}
        </>}
        {tab === 'links' && template && <>
          <div className="metrics-tab-actions">
            {canWrite && outdated.length > 0 && <button type="button" className="primary-button metrics-primary" disabled={dirty} aria-describedby={dirty ? 'metrics-propagate-reason' : undefined} onClick={() => setPropagating(template.currentVersion)}><Send size={14} aria-hidden="true" /> {t('metrics.editor.propagateVersion', undefined, { version: template.currentVersion })}</button>}
            {canWrite && outdated.length > 0 && dirty && <p id="metrics-propagate-reason" className="metrics-field-hint">{t('metrics.editor.saveFirst')}</p>}
          </div>
          {!template.links.length ? <div className="empty-context"><strong>{t('metrics.editor.noLinks')}</strong><span>{canOperate ? t('metrics.editor.noLinksHint') : ''}</span></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
            <thead><tr><th scope="col">{t('metrics.col.device')}</th><th scope="col">{t('metrics.col.applied')}</th><th scope="col">{t('metrics.col.overrides')}</th><th scope="col">{t('metrics.col.lastPropagated')}</th>{canOperate && <th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th>}</tr></thead>
            <tbody>{template.links.map((link) => <tr key={link.deviceId}>
              <td data-label={t('metrics.col.device')}>{openDevice ? <button type="button" className="link-button metrics-link" onClick={() => openDevice(link.deviceId)}><strong>{link.device.name}</strong></button> : <strong>{link.device.name}</strong>}<small>{[link.device.type, link.device.managementIp].filter(Boolean).join(' · ')}</small></td>
              <td data-label={t('metrics.col.applied')}><span className="mono">v{link.appliedVersion}</span> {link.appliedVersion < template.currentVersion ? <StateBadge variant="reserved">{t('metrics.editor.outdated')}</StateBadge> : <StateBadge variant="occupied">{t('metrics.editor.current')}</StateBadge>}{link.lastErrorCode && <small className="metrics-error-text">{metricErrorMessage(t, null, link.lastErrorCode)}</small>}</td>
              <td data-label={t('metrics.col.overrides')} className="mono">{link.overrideCount}</td>
              <td data-label={t('metrics.col.lastPropagated')} className="muted-cell">{link.lastPropagatedAt ? formatDateTime(link.lastPropagatedAt) : '—'}</td>
              {canOperate && <td className="table-actions"><button type="button" className="secondary-button danger" disabled={unlink.isPending} aria-label={t('metrics.unlink.named', undefined, { name: link.device.name })} onClick={() => void askUnlink(link.deviceId, link.device.name)}><Unlink size={13} /> {t('metrics.unlink.action')}</button></td>}
            </tr>)}</tbody>
          </table></div>}
        </>}
        {tab === 'versions' && template && <ol className="metrics-versions" reversed>{[...template.versions].sort((a, b) => b.version - a.version).map((version) => <li key={version.version}><span className="metrics-version-badge">v{version.version}</span>{version.version === template.currentVersion && <StateBadge variant="occupied">{t('metrics.editor.current')}</StateBadge>}<span>{version.changeNote || <em className="muted-cell">{t('metrics.editor.noChangeNote')}</em>}</span><small className="muted-cell">{formatDateTime(version.createdAt)}</small></li>)}</ol>}
      </div>
    </section>
    {propagating != null && template && <PropagateDialog templateId={template.id} templateName={template.name} version={propagating} close={() => { setPropagating(null); void refetch(); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); }} />}
    {cloning && template && <CloneDialog t={t} template={template} close={() => setCloning(false)} onCloned={(id) => { setCloning(false); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); onOpen(id); }} />}
    {linking && template && <ApplyDialog t={t} templateId={template.id} templateName={template.name} devices={devices} linkedIds={template.links.map((link) => link.deviceId)} close={() => setLinking(false)} onDone={() => { void refetch(); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); }} />}
    {confirmDialog}
  </>;
}

function describePath(t: UiText, definition: TemplateDefinition, error: FieldError): string {
  const at = parsePath(error.path);
  if (!at.list) return t('metrics.editor.templateField');
  const entry = at.index >= 0 ? definition[at.list][at.index] : undefined;
  const where = at.list === 'items' ? t('metrics.editor.tab.items') : t('metrics.editor.tab.rules');
  return [where, entry ? entry.name || entry.key || `#${at.index + 1}` : null].filter(Boolean).join(' › ');
}

function Field({ label, error, children, hint, className }: { label: string; error?: string; children: ReactNode; hint?: string; className?: string }) {
  return <label className={`${className ?? ''}${error ? ' has-error' : ''}`.trim() || undefined}><span>{label}</span>{children}{error ? <small className="metrics-field-error" role="alert">{error}</small> : hint ? <small>{hint}</small> : null}</label>;
}

const KEY_PATTERN = /^[a-z][a-z0-9._-]{1,63}$/;
const OID_PATTERN = /^\d+(\.\d+)+$/;
const errorText = (t: UiText, errors: FieldError[], field: string) => { const found = errors.find((error) => parsePath(error.path).field === field); return found ? fieldErrorText(t, found) : undefined; };

function ItemForm({ t, initial, isNew, errors, takenKeys, cancel, apply }: { t: UiText; initial: MetricItemDefinition; isNew: boolean; errors: FieldError[]; takenKeys: string[]; cancel: () => void; apply: (item: MetricItemDefinition) => void }) {
  const [item, setItem] = useState(initial);
  const [touched, setTouched] = useState(false);
  const set = (patch: Partial<MetricItemDefinition>) => setItem((value) => ({ ...value, ...patch }));
  const local = (field: string): string | undefined => {
    if (!touched) return errorText(t, errors, field);
    if (field === 'key' && !KEY_PATTERN.test(item.key)) return t('metrics.fieldError.KEY_INVALID');
    if (field === 'key' && takenKeys.includes(item.key)) return t('metrics.fieldError.KEY_DUPLICATE');
    if (field === 'name' && !item.name.trim()) return t('metrics.fieldError.NAME_INVALID');
    if (field === 'oid' && !OID_PATTERN.test(item.oid.trim())) return t('metrics.fieldError.OID_INVALID');
    return errorText(t, errors, field);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); setTouched(true); if (!KEY_PATTERN.test(item.key) || takenKeys.includes(item.key) || !item.name.trim() || !OID_PATTERN.test(item.oid.trim())) return; apply({ ...item, oid: item.oid.trim(), name: item.name.trim() }); };
  return <form className="metrics-entry-form" onSubmit={submit} noValidate aria-label={isNew ? t('metrics.editor.addItem') : t('metrics.editor.editItem')}>
    <h3>{isNew ? t('metrics.editor.addItem') : t('metrics.editor.editItemNamed', undefined, { name: initial.name || initial.key })}</h3>
    <div className="snmp-form-grid">
      <Field label={t('metrics.field.key')} error={local('key')} hint={t('metrics.field.keyHint')}><input className="mono" value={item.key} readOnly={!isNew} onChange={(event) => set({ key: event.target.value })} /></Field>
      <Field label={t('metrics.field.name')} error={local('name')}><input value={item.name} maxLength={METRIC_LIMITS.nameMax} onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label={t('metrics.col.oid')} error={local('oid')} hint={t('metrics.field.oidHint')}><input className="mono" value={item.oid} inputMode="decimal" onChange={(event) => set({ oid: event.target.value })} /></Field>
      <Field label={t('metrics.col.valueType')} error={local('valueType')}><select value={item.valueType} onChange={(event) => set({ valueType: event.target.value as MetricItemDefinition['valueType'] })}>{METRIC_VALUE_TYPES.map((value) => <option key={value} value={value}>{t(`metrics.valueType.${value}`)}</option>)}</select></Field>
      <Field label={t('metrics.col.unit')} error={local('unit')}><select value={item.unit} onChange={(event) => set({ unit: event.target.value })}>{METRIC_UNITS.map((unit) => <option key={unit} value={unit}>{unit || t('metrics.field.noUnit')}</option>)}</select></Field>
      <Field label={t('metrics.field.scale')} error={local('scale')} hint={t('metrics.field.scaleHint')}><input type="number" step="any" value={item.scale ?? 1} onChange={(event) => set({ scale: event.target.value === '' ? undefined : Number(event.target.value) })} /></Field>
      <Field label={t('metrics.col.interval')} error={local('intervalMinutes')}><select value={item.intervalMinutes} onChange={(event) => set({ intervalMinutes: Number(event.target.value) })}>{METRIC_INTERVALS.map((value) => <option key={value} value={value}>{formatInterval(value)}</option>)}</select></Field>
      <Field label={t('metrics.col.retention')} error={local('retentionDays')} hint={t('metrics.field.retentionHint', undefined, { min: METRIC_LIMITS.retentionMin, max: METRIC_LIMITS.retentionMax })}><input type="number" min={METRIC_LIMITS.retentionMin} max={METRIC_LIMITS.retentionMax} value={item.retentionDays ?? METRIC_LIMITS.retentionDefault} onChange={(event) => set({ retentionDays: Number(event.target.value) })} /></Field>
      <label className="metrics-check"><input type="checkbox" checked={Boolean(item.perInterface)} onChange={(event) => set({ perInterface: event.target.checked })} /><span>{t('metrics.field.perInterface')}</span></label>
      <label className="metrics-check"><input type="checkbox" checked={item.enabled !== false} onChange={(event) => set({ enabled: event.target.checked })} /><span>{t('metrics.field.enabled')}</span></label>
    </div>
    <div className="modal-actions"><button type="button" className="secondary-button" onClick={cancel}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary"><Check size={14} /> {isNew ? t('metrics.editor.addToTemplate') : t('metrics.editor.applyChanges')}</button></div>
  </form>;
}

const numberOrNull = (value: string) => value === '' ? null : Number(value);

function RuleForm({ t, initial, isNew, items, errors, takenKeys, cancel, apply }: { t: UiText; initial: MetricRuleDefinition; isNew: boolean; items: MetricItemDefinition[]; errors: FieldError[]; takenKeys: string[]; cancel: () => void; apply: (rule: MetricRuleDefinition) => void }) {
  const [rule, setRule] = useState(initial);
  const [touched, setTouched] = useState(false);
  const set = (patch: Partial<MetricRuleDefinition>) => setRule((value) => ({ ...value, ...patch }));
  const item = items.find((entry) => entry.key === rule.itemKey);
  const windowed = rule.function !== 'LAST';
  const hasCondition = Boolean(rule.operator) && rule.threshold != null;
  const local = (field: string): string | undefined => {
    if (touched) {
      if (field === 'key' && !KEY_PATTERN.test(rule.key)) return t('metrics.fieldError.KEY_INVALID');
      if (field === 'key' && takenKeys.includes(rule.key)) return t('metrics.fieldError.KEY_DUPLICATE');
      if (field === 'name' && !rule.name.trim()) return t('metrics.fieldError.NAME_INVALID');
      if (field === 'operator' && !hasCondition && !rule.noDataMinutes) return t('metrics.fieldError.CONDITION_REQUIRED');
      if (field === 'threshold' && Boolean(rule.operator) !== (rule.threshold != null)) return t('metrics.fieldError.CONDITION_INCOMPLETE');
      if (field === 'recoveryThreshold' && Boolean(rule.recoveryOperator) !== (rule.recoveryThreshold != null)) return t('metrics.fieldError.RECOVERY_INCOMPLETE');
    }
    return errorText(t, errors, field);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault(); setTouched(true);
    if (!KEY_PATTERN.test(rule.key) || takenKeys.includes(rule.key) || !rule.name.trim() || (!hasCondition && !rule.noDataMinutes) || Boolean(rule.operator) !== (rule.threshold != null) || Boolean(rule.recoveryOperator) !== (rule.recoveryThreshold != null)) return;
    apply({ ...rule, name: rule.name.trim(), windowMinutes: windowed ? rule.windowMinutes ?? 15 : undefined, ignoreAdminDown: item?.perInterface ? rule.ignoreAdminDown : undefined });
  };
  return <form className="metrics-entry-form" onSubmit={submit} noValidate aria-label={isNew ? t('metrics.editor.addRule') : t('metrics.editor.editRule')}>
    <h3>{isNew ? t('metrics.editor.addRule') : t('metrics.editor.editRuleNamed', undefined, { name: initial.name || initial.key })}</h3>
    <div className="snmp-form-grid">
      <Field label={t('metrics.field.key')} error={local('key')} hint={t('metrics.field.keyHint')}><input className="mono" value={rule.key} readOnly={!isNew} onChange={(event) => set({ key: event.target.value })} /></Field>
      <Field label={t('metrics.field.name')} error={local('name')}><input value={rule.name} maxLength={METRIC_LIMITS.nameMax} onChange={(event) => set({ name: event.target.value })} /></Field>
      <Field label={t('metrics.col.item')} error={local('itemKey')}><select value={rule.itemKey} onChange={(event) => set({ itemKey: event.target.value })}>{items.map((entry) => <option key={entry.key} value={entry.key}>{entry.name || entry.key}</option>)}</select></Field>
      <Field label={t('metrics.field.function')} error={local('function')} hint={t(`metrics.function.hint.${rule.function}`)}><select value={rule.function} onChange={(event) => set({ function: event.target.value as MetricRuleDefinition['function'] })}>{METRIC_FUNCTIONS.map((value) => <option key={value} value={value}>{t(`metrics.function.${value}`)}</option>)}</select></Field>
      {windowed && <Field label={t('metrics.field.window')} error={local('windowMinutes')} hint={t('metrics.field.windowHint', undefined, { max: METRIC_LIMITS.windowMinutesMax })}><input type="number" min={1} max={METRIC_LIMITS.windowMinutesMax} value={rule.windowMinutes ?? 15} onChange={(event) => set({ windowMinutes: Number(event.target.value) })} /></Field>}
      <Field label={t('metrics.field.operator')} error={local('operator')}><select value={rule.operator ?? ''} onChange={(event) => set({ operator: (event.target.value || null) as MetricRuleDefinition['operator'] })}><option value="">{t('metrics.field.noCondition')}</option>{METRIC_OPERATORS.map((value) => <option key={value} value={value}>{OPERATOR_SYMBOL[value]} {t(`metrics.operator.${value}`)}</option>)}</select></Field>
      <Field label={t('metrics.field.threshold')} error={local('threshold')} hint={item?.unit ? t('metrics.field.inUnit', undefined, { unit: item.unit }) : undefined}><input type="number" step="any" value={rule.threshold ?? ''} disabled={!rule.operator} onChange={(event) => set({ threshold: numberOrNull(event.target.value) })} /></Field>
      <Field label={t('metrics.field.severity')} error={local('severity')}><select value={rule.severity} onChange={(event) => set({ severity: event.target.value as MetricRuleDefinition['severity'] })}>{METRIC_SEVERITIES.map((value) => <option key={value} value={value}>{t(`metrics.severity.${value}`)}</option>)}</select></Field>
      <Field label={t('metrics.field.recoveryOperator')} error={local('recoveryOperator')} hint={t('metrics.field.recoveryHint')}><select value={rule.recoveryOperator ?? ''} disabled={!rule.operator} onChange={(event) => set({ recoveryOperator: (event.target.value || null) as MetricRuleDefinition['recoveryOperator'] })}><option value="">{t('metrics.field.sameAsCondition')}</option>{METRIC_OPERATORS.map((value) => <option key={value} value={value}>{OPERATOR_SYMBOL[value]} {t(`metrics.operator.${value}`)}</option>)}</select></Field>
      <Field label={t('metrics.field.recoveryThreshold')} error={local('recoveryThreshold')}><input type="number" step="any" value={rule.recoveryThreshold ?? ''} disabled={!rule.recoveryOperator} onChange={(event) => set({ recoveryThreshold: numberOrNull(event.target.value) })} /></Field>
      <Field label={t('metrics.field.noData')} error={local('noDataMinutes')} hint={t('metrics.field.noDataHint', undefined, { min: METRIC_LIMITS.noDataMin, max: METRIC_LIMITS.noDataMax })}><input type="number" min={METRIC_LIMITS.noDataMin} max={METRIC_LIMITS.noDataMax} value={rule.noDataMinutes ?? ''} placeholder={t('metrics.field.off')} onChange={(event) => set({ noDataMinutes: numberOrNull(event.target.value) })} /></Field>
      {item?.perInterface && <label className="metrics-check"><input type="checkbox" checked={Boolean(rule.ignoreAdminDown)} onChange={(event) => set({ ignoreAdminDown: event.target.checked })} /><span>{t('metrics.field.ignoreAdminDown')}</span></label>}
      <label className="metrics-check"><input type="checkbox" checked={rule.enabled !== false} onChange={(event) => set({ enabled: event.target.checked })} /><span>{t('metrics.field.enabled')}</span></label>
    </div>
    <p className="metrics-rule-preview" aria-live="polite"><span>{t('metrics.editor.rulePreview')}</span> <strong className="mono">{ruleCondition(rule)}</strong>{rule.noDataMinutes ? <span> · {t('metrics.editor.noDataAfter', undefined, { duration: formatInterval(rule.noDataMinutes) })}</span> : null}</p>
    <div className="modal-actions"><button type="button" className="secondary-button" onClick={cancel}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary"><Check size={14} /> {isNew ? t('metrics.editor.addToTemplate') : t('metrics.editor.applyChanges')}</button></div>
  </form>;
}
