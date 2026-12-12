'use client';

import { useId, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Copy, Link2, Search, X } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import type { UiText } from '@/components/ui/use-ui-text';
import type { DevicePickerOption } from '../health/device-picker';
import { cloneMetricTemplate, linkMetricTemplate, type LinkResult } from './metrics-api';
import { metricErrorMessage, StateBadge } from './metrics-shared';

export function CloneDialog({ t, template, close, onCloned }: { t: UiText; template: { id: string; name: string }; close: () => void; onCloned: (id: string) => void }) {
  const [name, setName] = useState(() => t('metrics.clone.defaultName', undefined, { name: template.name }).slice(0, 120));
  const clone = useMutation({ mutationFn: () => cloneMetricTemplate(template.id, name.trim()), onSuccess: (created) => onCloned(created.id) });
  const submit = (event: FormEvent) => { event.preventDefault(); if (name.trim()) clone.mutate(); };
  return <Modal title={t('metrics.clone.title', undefined, { name: template.name })} close={close}>
    <form className="modal-form" onSubmit={submit}>
      <p className="panel-description">{t('metrics.clone.description')}</p>
      <label>{t('metrics.clone.name')}<input value={name} maxLength={120} required autoFocus onChange={(event) => setName(event.target.value)} /></label>
      {clone.isError && <div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, clone.error)}</div>}
      <div className="modal-actions"><button type="button" className="secondary-button" onClick={close}>{t('metrics.action.cancel')}</button><button type="submit" className="primary-button metrics-primary" disabled={!name.trim() || clone.isPending}><Copy size={14} /> {t('metrics.clone.submit')}</button></div>
    </form>
  </Modal>;
}

/** Link a template to one or more devices of the site. Devices already linked are shown and cannot be picked twice. */
export function ApplyDialog({ t, templateId, templateName, devices, linkedIds = [], linkedState = 'ready', retryLinked, close, onDone }: { t: UiText; templateId: string; templateName: string; devices: DevicePickerOption[]; linkedIds?: string[]; /** Whether linkedIds is known yet: devices stay unpickable until it is. */ linkedState?: 'ready' | 'loading' | 'error'; retryLinked?: () => void; close: () => void; onDone: () => void }) {
  const ids = useId();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<LinkResult | null>(null);
  const linked = new Set(linkedIds);
  const words = query.trim().toLowerCase();
  const shown = devices.filter((device) => !words || `${device.name} ${device.managementIp ?? ''} ${device.type ?? ''}`.toLowerCase().includes(words));
  const link = useMutation({ mutationFn: () => linkMetricTemplate(templateId, selected), onSuccess: (value) => { setResult(value); onDone(); } });
  const nameOf = (id: string) => devices.find((device) => device.id === id)?.name ?? id;
  const toggle = (id: string) => setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  return <Modal title={t('metrics.apply.title', undefined, { name: templateName })} close={close}>
    <div className="modal-form metrics-apply">
      {result ? <>
        <ul className="metrics-result-list" aria-label={t('metrics.apply.results')}>{result.results.map((row) => <li key={row.deviceId}><strong>{nameOf(row.deviceId)}</strong>{row.status === 'FAILED' ? <StateBadge variant="excluded">{metricErrorMessage(t, null, row.code)}</StateBadge> : <StateBadge variant={row.status === 'LINKED' ? 'occupied' : 'inherited'}>{t(`metrics.apply.status.${row.status}`)}</StateBadge>}</li>)}</ul>
        <div className="modal-actions"><button type="button" className="primary-button metrics-primary" onClick={close}>{t('metrics.action.close')}</button></div>
      </> : <>
        <p className="panel-description">{t('metrics.apply.description')}</p>
        <label className="metrics-search"><span className="metrics-sr-only">{t('metrics.apply.search')}</span><Search size={14} aria-hidden="true" /><input type="search" placeholder={t('metrics.apply.search')} value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        {linkedState !== 'ready' && <p id={`${ids}-state`} className={`metrics-link-state${linkedState === 'error' ? ' is-error' : ''}`} role={linkedState === 'error' ? 'alert' : 'status'}>{linkedState === 'error' ? <>{t('metrics.apply.linkedFailed')} {retryLinked && <button type="button" className="secondary-button" onClick={retryLinked}>{t('metrics.action.retry')}</button>}</> : t('metrics.apply.linkedLoading')}</p>}
        {!devices.length ? <div className="empty-context"><strong>{t('metrics.apply.noDevices')}</strong></div> : <fieldset className="metrics-device-list"><legend className="metrics-sr-only">{t('metrics.apply.devices')}</legend>{shown.map((device) => <label key={device.id} className={linked.has(device.id) ? 'is-linked' : ''}><input type="checkbox" disabled={linked.has(device.id) || linkedState !== 'ready'} checked={linked.has(device.id) || selected.includes(device.id)} aria-describedby={linked.has(device.id) ? `${ids}-linked-${device.id}` : linkedState !== 'ready' ? `${ids}-state` : undefined} onChange={() => toggle(device.id)} /><span><strong>{device.name}</strong><small>{[device.type, device.managementIp].filter(Boolean).join(' · ')}</small></span>{linked.has(device.id) && <span id={`${ids}-linked-${device.id}`} className="metrics-linked-badge"><StateBadge variant="inherited">{t('metrics.apply.alreadyLinked')}</StateBadge></span>}</label>)}{!shown.length && <p className="panel-description">{t('metrics.apply.noMatch')}</p>}</fieldset>}
        {link.isError && <div className="ipam-alert error" role="alert"><X size={15} />{metricErrorMessage(t, link.error)}</div>}
        {!selected.length && <p id={`${ids}-pick`} className="metrics-field-hint">{t('metrics.apply.pickFirst')}</p>}
        <div className="modal-actions"><button type="button" className="secondary-button" onClick={close}>{t('metrics.action.cancel')}</button><button type="button" className="primary-button metrics-primary" disabled={!selected.length || link.isPending} aria-describedby={!selected.length ? `${ids}-pick` : undefined} onClick={() => link.mutate()}><Link2 size={14} /> {t('metrics.apply.submit', undefined, { count: selected.length })}</button></div>
      </>}
    </div>
  </Modal>;
}
