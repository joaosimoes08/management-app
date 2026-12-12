'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, RotateCcw, Send, X } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { useUiText, type UiText } from '@/components/ui/use-ui-text';
import { metricsKeys, previewMetricPropagation, propagateMetricTemplate, type EntryChange, type PropagationPreviewDevice, type PropagationResult } from './metrics-api';
import { fieldErrorText, metricErrorCode, metricErrorMessage, StateBadge } from './metrics-shared';

const show = (value: unknown) => value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** Every distinct item/rule change across the devices, once each. */
function unionChanges(devices: PropagationPreviewDevice[]): EntryChange[] {
  const seen = new Map<string, EntryChange>();
  for (const device of devices) for (const change of device.changes) { const id = `${change.kind}:${change.key}:${change.change}`; if (!seen.has(id)) seen.set(id, change); }
  return [...seen.values()];
}

/** Review what version N changes on each linked device, then propagate it to the devices picked (devices whose overrides would become invalid are blocked). */
export function PropagateDialog({ templateId, templateName, version, close }: { templateId: string; templateName: string; version: number; close: () => void }) {
  const t = useUiText();
  const { data: preview, isLoading, isError, error, refetch, isFetching } = useQuery({ queryKey: metricsKeys.preview(templateId, version), queryFn: () => previewMetricPropagation(templateId) });
  const [picked, setPicked] = useState<string[] | null>(null);
  const [result, setResult] = useState<PropagationResult | null>(null);
  const devices = useMemo(() => preview?.devices ?? [], [preview]);
  const selectable = devices.filter((device) => device.status === 'CHANGES');
  const selected = picked ?? selectable.map((device) => device.deviceId);
  const changes = useMemo(() => unionChanges(devices), [devices]);
  const counts = { CHANGES: selectable.length, UNCHANGED: devices.filter((device) => device.status === 'UNCHANGED').length, BLOCKED: devices.filter((device) => device.status === 'BLOCKED').length };
  const propagate = useMutation({ mutationFn: () => propagateMetricTemplate(templateId, preview!.toVersion, selected), onSuccess: setResult });
  const conflict = metricErrorCode(propagate.error) === 'METRIC_TEMPLATE_VERSION_CONFLICT';
  const toggle = (id: string) => setPicked(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]);
  const nameOf = (id: string) => devices.find((device) => device.deviceId === id)?.deviceName ?? id;
  const title = t('metrics.propagate.title', undefined, { name: templateName, version: preview?.toVersion ?? version });

  if (result) return <Modal title={title} close={close}>
    <div className="modal-form">
      <ul className="metrics-result-list" aria-label={t('metrics.propagate.results')}>{result.results.map((row) => <li key={row.deviceId}><strong>{nameOf(row.deviceId)}</strong>{row.status === 'FAILED' ? <StateBadge variant="excluded">{metricErrorMessage(t, null, row.code)}</StateBadge> : <StateBadge variant={row.status === 'APPLIED' ? 'occupied' : 'inherited'}>{t(`metrics.propagate.status.${row.status}`)}</StateBadge>}{row.status === 'APPLIED' && <small>{t('metrics.propagate.appliedDetail', undefined, { added: row.added ?? 0, updated: row.updated ?? 0, archived: row.archived ?? 0 })}</small>}</li>)}</ul>
      <div className="modal-actions"><button type="button" className="primary-button metrics-primary" onClick={close}>{t('metrics.action.close')}</button></div>
    </div>
  </Modal>;

  return <Modal title={title} close={close} className="metrics-propagate-modal">
    <div className="modal-form">
      <p className="panel-description">{t('metrics.propagate.description', undefined, { version: preview?.toVersion ?? version })}</p>
      {isError ? <div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, error)}</div>
        : isLoading ? <div className="empty-context" role="status"><strong>{t('metrics.propagate.loading')}</strong></div>
        : <>
          <div className="summary-stats metrics-stats" role="group" aria-label={t('metrics.propagate.summary')}>
            <div><strong>{counts.CHANGES}</strong><span>{t('metrics.propagate.stat.changes')}</span></div>
            <div><strong>{counts.UNCHANGED}</strong><span>{t('metrics.propagate.stat.unchanged')}</span></div>
            <div data-tone={counts.BLOCKED ? 'red' : undefined}><strong>{counts.BLOCKED}</strong><span>{t('metrics.propagate.stat.blocked')}</span></div>
          </div>
          {changes.length > 0 && <div className="metrics-change-list"><h3>{t('metrics.propagate.changes')}</h3><ul>{changes.map((change) => <li key={`${change.kind}:${change.key}:${change.change}`}><StateBadge variant={change.change === 'ADDED' ? 'occupied' : change.change === 'REMOVED' ? 'excluded' : 'reserved'}>{t(`metrics.propagate.change.${change.change}`)}</StateBadge><span>{t(`metrics.propagate.kind.${change.kind}`)} <strong>{change.name}</strong>{change.fields.length > 0 && <small className="mono">{change.fields.map((field) => `${field.field}: ${show(field.from)} → ${show(field.to)}`).join(' · ')}</small>}</span></li>)}</ul></div>}
          {!devices.length ? <div className="empty-context"><strong>{t('metrics.propagate.noDevices')}</strong></div> : <div className="ip-table-wrap metrics-table-wrap"><table className="ip-table metrics-table">
            <thead><tr><th scope="col"><span className="metrics-sr-only">{t('metrics.propagate.pick')}</span></th><th scope="col">{t('metrics.col.device')}</th><th scope="col">{t('metrics.col.applied')}</th><th scope="col">{t('metrics.propagate.col.changes')}</th><th scope="col">{t('metrics.propagate.col.preserved')}</th><th scope="col">{t('metrics.propagate.col.precheck')}</th></tr></thead>
            <tbody>{devices.map((device) => <DeviceRow key={device.deviceId} t={t} device={device} checked={selected.includes(device.deviceId)} toggle={() => toggle(device.deviceId)} />)}</tbody>
          </table></div>}
        </>}
      {propagate.isError && <div className="ipam-alert error metrics-conflict" role="alert"><X size={15} /><span>{metricErrorMessage(t, propagate.error)}</span>{conflict && <button type="button" className="secondary-button" disabled={isFetching} onClick={() => { propagate.reset(); setPicked(null); void refetch(); }}><RotateCcw size={13} /> {t('metrics.propagate.reloadPreview')}</button>}</div>}
      {preview && !selected.length && <p id="metrics-propagate-pick" className="metrics-field-hint">{t('metrics.propagate.pickFirst')}</p>}
      <div className="modal-actions">
        <button type="button" className="secondary-button" onClick={close}>{t('metrics.propagate.later', undefined, { version: preview?.toVersion ?? version })}</button>
        <button type="button" className="primary-button metrics-primary" disabled={!preview || !selected.length || propagate.isPending} aria-describedby={preview && !selected.length ? 'metrics-propagate-pick' : undefined} onClick={() => propagate.mutate()}><Send size={14} /> {t('metrics.propagate.submit', undefined, { count: selected.length })}</button>
      </div>
    </div>
  </Modal>;
}

function DeviceRow({ t, device, checked, toggle }: { t: UiText; device: PropagationPreviewDevice; checked: boolean; toggle: () => void }) {
  const preserved = device.preservedOverrides.map((entry) => `${entry.path}: ${show(entry.deviceValue)}`).join('\n');
  return <tr>
    <td><input type="checkbox" checked={checked} disabled={device.status !== 'CHANGES'} aria-describedby={device.status !== 'CHANGES' ? `metrics-precheck-${device.deviceId}` : undefined} onChange={toggle} aria-label={t('metrics.propagate.pickNamed', undefined, { name: device.deviceName })} /></td>
    <td data-label={t('metrics.col.device')}><strong>{device.deviceName}</strong></td>
    <td data-label={t('metrics.col.applied')} className="mono">v{device.fromVersion} → v{device.toVersion}</td>
    <td data-label={t('metrics.propagate.col.changes')} className="mono">{device.changes.length}{device.droppedOverrides.length > 0 && <small className="metrics-warning-text">{t('metrics.propagate.dropped', undefined, { count: device.droppedOverrides.length })}</small>}</td>
    <td data-label={t('metrics.propagate.col.preserved')} title={preserved || undefined}>{device.preservedOverrides.length ? <span className="mono">{device.preservedOverrides.length}</span> : '—'}</td>
    <td data-label={t('metrics.propagate.col.precheck')} id={`metrics-precheck-${device.deviceId}`}>{device.status === 'BLOCKED' ? <><StateBadge variant="excluded">{t('metrics.propagate.status.BLOCKED')}</StateBadge>{(device.errors ?? []).slice(0, 3).map((error, index) => <small key={index} className="metrics-error-text">{error.path}: {fieldErrorText(t, error)}</small>)}</> : device.status === 'CHANGES' ? <StateBadge variant="occupied"><Check size={11} aria-hidden="true" /> {t('metrics.propagate.status.READY')}</StateBadge> : <StateBadge variant="inherited">{t('metrics.propagate.status.UNCHANGED')}</StateBadge>}</td>
  </tr>;
}
