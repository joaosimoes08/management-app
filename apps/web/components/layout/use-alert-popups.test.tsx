import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OperationEvent } from '@/features/operations/sse';
import type { AlertDetail } from '@/features/operations/api';
import { ToastProvider } from '@/components/ui/toast';
import { unavailableTopbarState, type TopbarState } from './topbar-state';
import { ALERT_BURST_LIMIT, ALERT_BURST_WINDOW_MS, useAlertPopups } from './use-alert-popups';

const mocks = vi.hoisted(() => ({ onEvent: undefined as undefined | ((event: OperationEvent) => void), getAlert: vi.fn(), acknowledge: vi.fn() }));
vi.mock('@/features/operations/use-operational-events', () => ({ useOperationalEvents: ({ onEvent }: { onEvent: (event: OperationEvent) => void }) => { mocks.onEvent = onEvent; return { data: undefined, connected: true, error: null }; } }));
vi.mock('@/features/operations/api', () => ({ getOperationalAlert: mocks.getAlert, acknowledgeOperationalAlert: mocks.acknowledge }));

const LOADED_AT = '2026-11-28T21:00:00.000Z';
const loaded: TopbarState = { environment: { state: 'OPERATIONAL', services: [] }, alerts: [], processes: [], updatedAt: LOADED_AT };
const alert = (id: string, patch: Partial<AlertDetail> = {}): AlertDetail => ({
  id, source: 'SNMP_POLL', status: 'OPEN', severity: 'CRITICAL', title: `Equipamento ${id} inacessível`, detail: 'Sem resposta a SNMP.',
  actionHref: `/infraestrutura/equipamentos/${id}`, firstOccurredAt: '2026-11-28T21:05:00.000Z', lastOccurredAt: '2026-11-28T21:05:00.000Z',
  site: { id: 's1', name: 'Lisboa DC' }, device: { id: 'd1', name: 'core-sw-01', managementIp: '10.20.0.1' }, canAct: true, history: [], ...patch,
});
const alerts = new Map<string, AlertDetail>();

function Popups({ state }: { state: TopbarState }) { useAlertPopups(state); return null; }
const renderPopups = (state: TopbarState = loaded) => render(<ToastProvider><Popups state={state} /></ToastProvider>);
const cards = () => [...document.querySelectorAll<HTMLElement>('.toast')];
const emit = async (event: string, alertId?: string, extra: Record<string, unknown> = {}) => { await act(async () => { mocks.onEvent?.({ event, data: alertId ? { alertId, type: event, ...extra } : {} }); await Promise.resolve(); await Promise.resolve(); }); };
/** An `alert.updated` as the API sends it (#253): previousSeverity only when the severity changed. */
const update = (id: string, severity: string, previousSeverity?: string) => emit('alert.updated', id, { change: 'updated', status: 'OPEN', severity, ...(previousSeverity ? { previousSeverity } : {}) });

beforeEach(() => {
  alerts.clear();
  mocks.getAlert.mockImplementation((id: string) => (alerts.has(id) ? Promise.resolve(alerts.get(id)) : Promise.reject(new Error('404'))));
  mocks.acknowledge.mockResolvedValue({});
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); mocks.onEvent = undefined; });

describe('useAlertPopups', () => {
  it('pops up a new CRITICAL alert as a sticky alert toast that links to it and can acknowledge it', async () => {
    alerts.set('a1', alert('a1'));
    renderPopups();
    await emit('alert.upserted', 'a1');
    expect(mocks.getAlert).toHaveBeenCalledWith('a1');
    const [card] = cards();
    expect(card).toHaveAttribute('data-kind', 'alert');
    expect(card).toHaveAttribute('data-severity', 'CRITICAL');
    expect(card).toHaveAttribute('data-sticky');
    expect(card).toHaveTextContent('Equipamento a1 inacessível');
    expect(card.querySelector('.toast-meta')).toHaveTextContent(/^Lisboa DC · core-sw-01 · 10\.20\.0\.1 · \d{2}:\d{2}$/);
    expect(screen.getByRole('link', { name: 'Abrir alerta' })).toHaveAttribute('href', '/infraestrutura/equipamentos/a1');
    fireEvent.click(screen.getByRole('button', { name: 'Reconhecer' }));
    expect(mocks.acknowledge).toHaveBeenCalledWith('a1');
    expect(cards()).toHaveLength(0);
  });

  it('gives no pop-up to the trap regroup: group alerts opened now for traps received earlier (#253)', async () => {
    // #253 creates a group alert with firstOccurredAt = regroup time and lastOccurredAt = its latest trap.
    const regroupAt = '2026-11-28T23:00:00.000Z';
    alerts.set('before-load', alert('before-load', { firstOccurredAt: regroupAt, lastOccurredAt: '2026-11-28T20:30:00.000Z' }));
    alerts.set('while-open', alert('while-open', { firstOccurredAt: regroupAt, lastOccurredAt: '2026-11-28T22:00:00.000Z' }));
    // a genuinely new trap: recorded within one reconciler pass of its receipt
    alerts.set('fresh', alert('fresh', { firstOccurredAt: '2026-11-28T23:00:20.000Z', lastOccurredAt: '2026-11-28T23:00:05.000Z' }));
    renderPopups();
    for (const id of ['before-load', 'while-open']) await emit('alert.upserted', id);
    expect(cards()).toHaveLength(0);
    await emit('alert.upserted', 'fresh');
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveTextContent('Equipamento fresh inacessível');
  });

  it('gives HIGH a timed toast and leaves WARNING, INFO and closed alerts to the bell', async () => {
    alerts.set('high', alert('high', { severity: 'HIGH', canAct: false }));
    alerts.set('warn', alert('warn', { severity: 'WARNING' }));
    alerts.set('info', alert('info', { severity: 'INFO' }));
    alerts.set('acked', alert('acked', { status: 'ACKNOWLEDGED' }));
    renderPopups();
    for (const id of ['high', 'warn', 'info', 'acked']) await emit('alert.upserted', id);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveAttribute('data-severity', 'HIGH');
    expect(cards()[0]).not.toHaveAttribute('data-sticky');
    expect(cards()[0].querySelector('.toast-progress')).not.toBeNull();
    // A read-only user gets no Acknowledge button.
    expect(screen.queryByRole('button', { name: 'Reconhecer' })).toBeNull();
  });

  it('never pops up alerts that were already there at page load, nor before the first load succeeded', async () => {
    alerts.set('old', alert('old', { firstOccurredAt: '2026-11-28T20:00:00.000Z', lastOccurredAt: '2026-11-28T21:10:00.000Z' }));
    alerts.set('new', alert('new'));
    const view = renderPopups(unavailableTopbarState());
    await emit('alert.upserted', 'new');
    expect(mocks.getAlert).not.toHaveBeenCalled();
    view.rerender(<ToastProvider><Popups state={loaded} /></ToastProvider>);
    await emit('alert.upserted', 'old');
    expect(mocks.getAlert).toHaveBeenCalledWith('old');
    expect(cards()).toHaveLength(0);
    await emit('alert.upserted', 'new');
    expect(cards()).toHaveLength(1);
  });

  it('ignores heartbeats, snapshots and alert updates without an escalation', async () => {
    alerts.set('a1', alert('a1'));
    renderPopups();
    await emit('heartbeat');
    await emit('snapshot', 'a1');
    await emit('alert.updated', 'a1');
    expect(mocks.getAlert).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
  });

  it('de-duplicates by alert id: a repeat folds into the open toast as ×N, and a closed one never returns', async () => {
    alerts.set('a1', alert('a1'));
    renderPopups();
    await emit('alert.upserted', 'a1');
    await emit('alert.upserted', 'a1');
    await emit('alert.upserted', 'a1');
    expect(mocks.getAlert).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(1);
    expect(cards()[0].querySelector('.toast-repeat')).toHaveTextContent('×3');
    fireEvent.click(screen.getByRole('button', { name: 'Fechar notificação' }));
    await emit('alert.upserted', 'a1');
    expect(cards()).toHaveLength(0);
    expect(mocks.getAlert).toHaveBeenCalledTimes(1);
  });

  it('folds a storm into one summary toast past three new alerts in 5 s, keeping at most three visible', async () => {
    for (let index = 1; index <= 6; index += 1) alerts.set(`a${index}`, alert(`a${index}`, { severity: index === 5 ? 'CRITICAL' : 'HIGH' }));
    renderPopups();
    for (let index = 1; index <= 6; index += 1) await emit('alert.upserted', `a${index}`);
    // Three single toasts plus one summary (×3: a4, a5, a6); the stack shows three and "+1 more".
    expect(document.querySelectorAll('.toast')).toHaveLength(3);
    const summary = cards()[0];
    expect(summary).toHaveTextContent('Mais alertas novos');
    expect(summary.querySelector('.toast-repeat')).toHaveTextContent('×3');
    // The summary takes the most severe alert it folded (a5 is CRITICAL), so it stays until closed.
    expect(summary).toHaveAttribute('data-severity', 'CRITICAL');
    expect(screen.getByRole('link', { name: 'Abrir alertas' })).toHaveAttribute('href', '/alertas?scope=all');
    expect(screen.getByRole('button', { name: '+1 mais' })).toBeInTheDocument();
    expect(ALERT_BURST_LIMIT).toBe(3);
  });

  it('shows single toasts again once the burst window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T21:06:00.000Z'));
    for (let index = 1; index <= 4; index += 1) alerts.set(`a${index}`, alert(`a${index}`, { severity: 'HIGH' }));
    renderPopups();
    for (let index = 1; index <= 3; index += 1) await emit('alert.upserted', `a${index}`);
    vi.setSystemTime(Date.now() + ALERT_BURST_WINDOW_MS + 1);
    await emit('alert.upserted', 'a4');
    expect(cards().map((card) => card.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Equipamento a4 inacessível')]));
    expect(document.body).not.toHaveTextContent('Mais alertas novos');
  });
  describe('escalation counts as new', () => {
    it('pops up a WARNING alert that rises to HIGH, even though it was decided at WARNING', async () => {
      alerts.set('a1', alert('a1', { severity: 'WARNING' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(cards()).toHaveLength(0);
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      await update('a1', 'HIGH', 'WARNING');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'HIGH');
    });

    it('pops up an escalation of an alert that began before the page loaded', async () => {
      alerts.set('old', alert('old', { severity: 'CRITICAL', firstOccurredAt: '2026-11-28T20:00:00.000Z', lastOccurredAt: '2026-11-28T20:00:00.000Z' }));
      renderPopups();
      await update('old', 'CRITICAL', 'WARNING');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
    });

    it('upgrades an open HIGH toast to CRITICAL in place, and it then stays until closed', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(cards()[0]).not.toHaveAttribute('data-sticky');
      alerts.set('a1', alert('a1', { severity: 'CRITICAL' }));
      await update('a1', 'CRITICAL', 'HIGH');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
      expect(cards()[0]).toHaveAttribute('data-sticky');
      // Past the HIGH timeout (30 s) it is still there.
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(cards()).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'Fechar notificação' }));
      expect(cards()).toHaveLength(0);
    });

    it('pops up again when a closed HIGH alert becomes CRITICAL', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      fireEvent.click(screen.getByRole('button', { name: 'Fechar notificação' }));
      expect(cards()).toHaveLength(0);
      alerts.set('a1', alert('a1', { severity: 'CRITICAL' }));
      await update('a1', 'CRITICAL', 'HIGH');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
    });

    it('does nothing new for an alert.updated at the same severity', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      await update('a1', 'HIGH');
      expect(mocks.getAlert).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(1);
      expect(cards()[0].querySelector('.toast-repeat')).toBeNull();
    });

    it('does nothing when the severity goes down', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      alerts.set('a2', alert('a2', { severity: 'HIGH' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      fireEvent.click(screen.getByRole('button', { name: 'Fechar notificação' }));
      await update('a1', 'HIGH', 'CRITICAL');
      await update('a2', 'WARNING', 'HIGH');
      expect(mocks.getAlert).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(0);
    });
  });
});
