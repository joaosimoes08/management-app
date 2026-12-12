'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Eye, Layers, Link2, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { PageToolbarPortal } from '@/components/layout/app-shell';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useUiText } from '@/components/ui/use-ui-text';
import { formatDateTime } from '@/lib/format/date';
import type { DevicePickerOption } from '../health/device-picker';
import { deleteMetricTemplate, getMetricTemplate, listMetricTemplates, metricsKeys, type MetricTemplateSummary } from './metrics-api';
import { metricErrorMessage, StateBadge } from './metrics-shared';
import { TemplateEditor } from './template-editor';
import { ApplyDialog, CloneDialog } from './template-dialogs';

type Filter = 'all' | 'builtIn' | 'custom' | 'unlinked';
const filters: Filter[] = ['all', 'builtIn', 'custom', 'unlinked'];
const matches = (filter: Filter, template: MetricTemplateSummary) => filter === 'all' || (filter === 'builtIn' ? template.builtIn : filter === 'custom' ? !template.builtIn : template.linkedDevices === 0);

export interface MetricTemplatesViewProps {
  /** ADMIN: create, edit, clone, delete and propagate templates. */
  canWrite: boolean;
  /** ADMIN or NETWORK_OPERATOR: link templates to devices and unlink them. */
  canOperate: boolean;
  /** SNMP-capable devices of the active site (switches, routers, firewalls). */
  devices: DevicePickerOption[];
  openDevice?: (deviceId: string) => void;
}

/** SNMP › Templates: the metric template list; opens the editor and the clone / apply dialogs. */
export function MetricTemplatesView({ canWrite, canOperate, devices, openDevice }: MetricTemplatesViewProps) {
  const t = useUiText();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [cloning, setCloning] = useState<MetricTemplateSummary | null>(null);
  const [applying, setApplying] = useState<MetricTemplateSummary | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const { confirm, confirmDialog } = useConfirm();
  const { data: templates, isLoading, isError, error: loadError, isFetching, refetch } = useQuery({ queryKey: metricsKeys.templates, queryFn: listMetricTemplates });
  /** The apply dialog needs the template's current links so already-linked devices show as such (the list only has counts). */
  const needsLinks = Boolean(applying && applying.linkedDevices > 0);
  const applyingDetail = useQuery({ queryKey: metricsKeys.template(applying?.id ?? 'none'), queryFn: () => getMetricTemplate(applying!.id), enabled: needsLinks });
  const remove = useMutation({
    mutationFn: (template: MetricTemplateSummary) => deleteMetricTemplate(template.id),
    onSuccess: (_, template) => { setError(''); setNotice(t('metrics.templates.deleted', undefined, { name: template.name })); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); },
    onError: (failure) => { setNotice(''); setError(metricErrorMessage(t, failure)); },
  });
  const visible = useMemo(() => (templates ?? []).filter((template) => matches(filter, template)), [templates, filter]);
  const counts = useMemo(() => Object.fromEntries(filters.map((value) => [value, (templates ?? []).filter((template) => matches(value, template)).length])) as Record<Filter, number>, [templates]);

  if (editing) return <TemplateEditor key={editing.id ?? 'new'} templateId={editing.id} canWrite={canWrite} canOperate={canOperate} devices={devices} openDevice={openDevice} onOpen={(id) => setEditing({ id })} onBack={() => setEditing(null)} />;

  const askDelete = async (template: MetricTemplateSummary) => {
    const ok = await confirm({ title: t('metrics.templates.deleteTitle'), message: t('metrics.templates.deleteMessage', undefined, { name: template.name }), confirmLabel: t('metrics.templates.delete'), destructive: true });
    if (ok) remove.mutate(template);
  };
  const totalLinked = (templates ?? []).reduce((sum, template) => sum + template.linkedDevices, 0);
  const totalOutdated = (templates ?? []).reduce((sum, template) => sum + template.outdatedDevices, 0);

  return <>
    <PageToolbarPortal><div className="metrics-toolbar">
      <button type="button" className="topbar-action secondary-button snmp-action-button" onClick={() => void refetch()}><RefreshCw size={14} className={isFetching ? 'spin' : ''} /> {t('metrics.action.refresh')}</button>
      {canWrite && <button type="button" className="topbar-action primary-button snmp-action-button metrics-primary" onClick={() => setEditing({ id: null })}><Plus size={14} /> {t('metrics.templates.new')}</button>}
    </div></PageToolbarPortal>
    <section className="metrics-panel" aria-labelledby="metric-templates-heading">
      <div className="panel-heading"><div><h2 id="metric-templates-heading">{t('metrics.templates.title')}</h2><p className="panel-description">{t('metrics.templates.description')}</p></div></div>
      {!canWrite && <p className="ipam-scope-note" role="note">{canOperate ? t('metrics.templates.operatorNote') : t('metrics.templates.readOnlyNote')}</p>}
      {error && <div className="ipam-alert error" role="alert"><X size={15} />{error}</div>}
      {notice && <div className="ipam-alert" role="status">{notice}</div>}
      <div className="summary-stats metrics-stats" role="group" aria-label={t('metrics.templates.summary')}>
        <div><strong>{templates?.length ?? 0}</strong><span>{t('metrics.templates.stat.templates')}</span></div>
        <div><strong>{totalLinked}</strong><span>{t('metrics.templates.stat.linked')}</span></div>
        <div><strong>{totalOutdated}</strong><span>{t('metrics.templates.stat.outdated')}</span></div>
      </div>
      <div className="filter-chip-bar metrics-chips" role="group" aria-label={t('metrics.templates.filterLabel')}>
        {filters.map((value) => <button type="button" key={value} className="filter-chip" aria-pressed={filter === value} onClick={() => setFilter(value)}>{t(`metrics.templates.filter.${value}`)} <span>{counts[value]}</span></button>)}
      </div>
      {isError ? <div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, loadError)}</div>
        : isLoading ? <div className="empty-context" role="status"><Layers size={22} /><strong>{t('metrics.templates.loading')}</strong></div>
        : !visible.length ? <div className="empty-context"><Layers size={22} /><strong>{templates?.length ? t('metrics.templates.emptyFiltered') : t('metrics.templates.empty')}</strong><span>{canWrite ? t('metrics.templates.emptyHintAdmin') : t('metrics.templates.emptyHint')}</span></div>
        : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
          <thead><tr><th scope="col">{t('metrics.templates.col.template')}</th><th scope="col">{t('metrics.templates.col.type')}</th><th scope="col">{t('metrics.templates.col.version')}</th><th scope="col">{t('metrics.templates.col.items')}</th><th scope="col">{t('metrics.templates.col.rules')}</th><th scope="col">{t('metrics.templates.col.linked')}</th><th scope="col">{t('metrics.templates.col.updated')}</th><th scope="col"><span className="metrics-sr-only">{t('metrics.templates.col.actions')}</span></th></tr></thead>
          <tbody>{visible.map((template) => <tr key={template.id}>
            <td data-label={t('metrics.templates.col.template')}><strong>{template.name}</strong>{template.description && <small>{template.description}</small>}</td>
            <td data-label={t('metrics.templates.col.type')}>{template.builtIn ? <StateBadge variant="inherited">{t('metrics.templates.builtIn')}</StateBadge> : <StateBadge variant="free">{t('metrics.templates.custom')}</StateBadge>}</td>
            <td data-label={t('metrics.templates.col.version')} className="mono">v{template.currentVersion}</td>
            <td data-label={t('metrics.templates.col.items')} className="mono">{template.itemCount}</td>
            <td data-label={t('metrics.templates.col.rules')} className="mono">{template.ruleCount}</td>
            <td data-label={t('metrics.templates.col.linked')}><span className="mono">{template.linkedDevices}</span>{template.outdatedDevices > 0 && <small className="metrics-warning-text">{t('metrics.templates.outdatedCount', undefined, { count: template.outdatedDevices, version: template.currentVersion })}</small>}</td>
            <td data-label={t('metrics.templates.col.updated')} className="muted-cell">{formatDateTime(template.updatedAt)}</td>
            <td className="table-actions"><span className="button-row metrics-row-actions">
              <button type="button" className="secondary-button" onClick={() => setEditing({ id: template.id })} aria-label={t(canWrite && !template.builtIn ? 'metrics.templates.editNamed' : 'metrics.templates.viewNamed', undefined, { name: template.name })}>{canWrite && !template.builtIn ? <><Pencil size={13} /> {t('metrics.action.edit')}</> : <><Eye size={13} /> {t('metrics.action.view')}</>}</button>
              {canWrite && <button type="button" className="secondary-button" onClick={() => setCloning(template)} aria-label={t('metrics.templates.cloneNamed', undefined, { name: template.name })}><Copy size={13} /> {t('metrics.action.clone')}</button>}
              {canOperate && <button type="button" className="secondary-button" onClick={() => setApplying(template)} aria-label={t('metrics.templates.applyNamed', undefined, { name: template.name })}><Link2 size={13} /> {t('metrics.action.apply')}</button>}
              {canWrite && !template.builtIn && <button type="button" className="secondary-button danger" disabled={template.linkedDevices > 0 || remove.isPending} aria-describedby={template.linkedDevices > 0 ? `metrics-delete-reason-${template.id}` : undefined} aria-label={t('metrics.templates.deleteNamed', undefined, { name: template.name })} onClick={() => void askDelete(template)}><Trash2 size={13} aria-hidden="true" /></button>}
              {canWrite && !template.builtIn && template.linkedDevices > 0 && <span id={`metrics-delete-reason-${template.id}`} className="metrics-sr-only">{t('metrics.templates.deleteBlocked')}</span>}
            </span></td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    {cloning && <CloneDialog t={t} template={cloning} close={() => setCloning(null)} onCloned={(id) => { setCloning(null); void queryClient.invalidateQueries({ queryKey: metricsKeys.templates }); setEditing({ id }); }} />}
    {applying && <ApplyDialog t={t} templateId={applying.id} templateName={applying.name} devices={devices} linkedIds={needsLinks ? applyingDetail.data?.links.map((link) => link.deviceId) : []} linkedState={!needsLinks || applyingDetail.data ? 'ready' : applyingDetail.isError ? 'error' : 'loading'} retryLinked={() => void applyingDetail.refetch()} close={() => setApplying(null)} onDone={() => void queryClient.invalidateQueries({ queryKey: metricsKeys.templates })} />}
    {confirmDialog}
  </>;
}
