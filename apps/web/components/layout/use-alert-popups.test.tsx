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
/** A repeat as the API sends it: `alert.updated`, change `repeated`, no count and no previousSeverity. */
const repeat = (id: string, severity = 'CRITICAL') => emit('alert.updated', id, { change: 'repeated', status: 'OPEN', severity });
const repeatCount = () => cards()[0]?.querySelector('.toast-repeat')?.textContent ?? null;
/** A read whose answer the test hands over later, to put two reads in flight at once. */
function deferred() {
  let resolve!: (value: AlertDetail) => void;
  const promise = new Promise<AlertDetail>((done) => { resolve = done; });
  return { promise, resolve: async (value: AlertDetail) => { await act(async () => { resolve(value); await promise; await Promise.resolve(); }); } };
}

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

  it('updates ×N on a live repeat (alert.updated, change repeated) to the alert\'s real occurrence count', async () => {
    alerts.set('a1', alert('a1', { occurrenceCount: 1 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    expect(repeatCount()).toBeNull();
    alerts.set('a1', alert('a1', { occurrenceCount: 2 }));
    await repeat('a1');
    expect(repeatCount()).toBe('×2');
    // The dashboard's case: the list shows 3 occurrences, and so does the open toast.
    alerts.set('a1', alert('a1', { occurrenceCount: 3 }));
    await repeat('a1');
    expect(cards()).toHaveLength(1);
    expect(repeatCount()).toBe('×3');
    expect(mocks.getAlert).toHaveBeenCalledTimes(3);
  });

  it('updates ×N on a trap repeat sent as change "updated", the exact payload captured from the #253 API', async () => {
    const id = '0bb55f69-a85e-4654-a272-fa7ee5bd98e3';
    const trap = { source: 'SNMP_TRAP' as const, severity: 'HIGH' as const, title: 'Trap SNMP QA_TEST' };
    alerts.set(id, alert(id, { ...trap, occurrenceCount: 1 }));
    renderPopups();
    // Captured 2026-11-29 from /api/v1/operations/events on the QA API (:3101), two HIGH traps 20 s apart, one group.
    await act(async () => { mocks.onEvent?.({ event: 'alert.upserted', data: { type: 'alert.upserted', change: 'opened', alertId: id, siteId: 'e8baa8b5-fc28-4346-802d-972a3f1fee25', source: 'SNMP_TRAP', severity: 'HIGH', status: 'OPEN', title: 'Trap SNMP QA_TEST', href: '/infraestrutura/equipamentos/37987c28-e763-4ce2-a60f-d7242313eacf?siteId=e8baa8b5-fc28-4346-802d-972a3f1fee25', occurredAt: '2026-11-29T03:52:27.017Z' } }); await Promise.resolve(); await Promise.resolve(); });
    expect(cards()).toHaveLength(1);
    expect(repeatCount()).toBeNull();
    alerts.set(id, alert(id, { ...trap, occurrenceCount: 2 }));
    await act(async () => { mocks.onEvent?.({ event: 'alert.updated', data: { type: 'alert.updated', change: 'updated', alertId: id, siteId: 'e8baa8b5-fc28-4346-802d-972a3f1fee25', source: 'SNMP_TRAP', severity: 'HIGH', status: 'OPEN', title: 'Trap SNMP QA_TEST', href: '/infraestrutura/equipamentos/37987c28-e763-4ce2-a60f-d7242313eacf?siteId=e8baa8b5-fc28-4346-802d-972a3f1fee25', occurredAt: '2026-11-29T03:52:47.025Z' } }); await Promise.resolve(); await Promise.resolve(); });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveAttribute('data-severity', 'HIGH');
    expect(repeatCount()).toBe('×2');
  });

  it('restarts a HIGH toast\'s timer when a repeat raises ×N', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 1 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    await act(async () => { vi.advanceTimersByTime(20_000); });
    alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 2 }));
    await update('a1', 'HIGH');
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(cards()).toHaveLength(1);
    expect(repeatCount()).toBe('×2');
  });

  it('does not re-read an open toast for a resolved update, and leaves the toast as it is', async () => {
    alerts.set('a1', alert('a1', { occurrenceCount: 1 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    alerts.set('a1', alert('a1', { status: 'RESOLVED', occurrenceCount: 2 }));
    await emit('alert.updated', 'a1', { change: 'resolved', status: 'RESOLVED', severity: 'CRITICAL' });
    expect(mocks.getAlert).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(1);
    expect(repeatCount()).toBeNull();
  });

  it('never raises an open toast for an alert that is no longer OPEN, but still takes its count', async () => {
    alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 1 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    // The read answers after the alert was resolved (or acknowledged) and its last state was CRITICAL.
    for (const status of ['ACKNOWLEDGED', 'RESOLVED'] as const) {
      alerts.set('a1', alert('a1', { status, severity: 'CRITICAL', occurrenceCount: 3 }));
      await update('a1', 'CRITICAL', 'HIGH');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'HIGH');
      expect(cards()[0]).not.toHaveAttribute('data-sticky');
      expect(repeatCount()).toBe('×3');
    }
  });

  it('drops a stale repeat read that answers after a newer one, so ×N never goes backwards', async () => {
    alerts.set('a1', alert('a1', { occurrenceCount: 1 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    const older = deferred(); const newer = deferred();
    mocks.getAlert.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await repeat('a1');
    await repeat('a1');
    await newer.resolve(alert('a1', { occurrenceCount: 3 }));
    await older.resolve(alert('a1', { occurrenceCount: 2 }));
    expect(repeatCount()).toBe('×3');
  });

  it('starts a new toast at the alert\'s occurrence count, and a closed one never returns', async () => {
    alerts.set('a1', alert('a1', { occurrenceCount: 2 }));
    renderPopups();
    await emit('alert.upserted', 'a1');
    expect(repeatCount()).toBe('×2');
    fireEvent.click(screen.getByRole('button', { name: 'Fechar notificação' }));
    await repeat('a1');
    await emit('alert.upserted', 'a1');
    expect(cards()).toHaveLength(0);
    expect(mocks.getAlert).toHaveBeenCalledTimes(1);
  });

  it('reads a new alert once while that read is in flight, and tries again after a failed read', async () => {
    const first = deferred();
    mocks.getAlert.mockReturnValueOnce(Promise.reject(new Error('503'))).mockReturnValueOnce(first.promise);
    renderPopups();
    await emit('alert.upserted', 'a1');
    expect(cards()).toHaveLength(0);
    await emit('alert.upserted', 'a1');
    await emit('alert.upserted', 'a1');
    expect(mocks.getAlert).toHaveBeenCalledTimes(2);
    await first.resolve(alert('a1'));
    expect(cards()).toHaveLength(1);
    expect(repeatCount()).toBeNull();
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
      // An escalation is a state change, not a repeat: no ×2.
      expect(repeatCount()).toBeNull();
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

    it('keeps one toast at its level for an alert.updated at the same severity, re-reading only its count', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      await update('a1', 'HIGH');
      expect(mocks.getAlert).toHaveBeenCalledTimes(2);
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'HIGH');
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

    it('takes ×N from the alert\'s occurrenceCount on an escalation, with no +1 of its own', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 1 }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(repeatCount()).toBeNull();
      // occurrenceCount 2 escalating → ×2 (the read's count, not 1 + 1 for the escalation on top of it).
      alerts.set('a1', alert('a1', { severity: 'CRITICAL', occurrenceCount: 2 }));
      await update('a1', 'CRITICAL', 'HIGH');
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
      expect(repeatCount()).toBe('×2');
      alerts.set('a1', alert('a1', { severity: 'CRITICAL', occurrenceCount: 3 }));
      await repeat('a1');
      expect(repeatCount()).toBe('×3');
    });

    it('shows no ×N badge when an alert with occurrenceCount 1 escalates', async () => {
      alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 1 }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      alerts.set('a1', alert('a1', { severity: 'CRITICAL', occurrenceCount: 1 }));
      await update('a1', 'CRITICAL', 'HIGH');
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
      expect(repeatCount()).toBeNull();
    });

    it('a new toast opened by an escalation starts at the alert\'s occurrenceCount', async () => {
      alerts.set('a1', alert('a1', { severity: 'WARNING', occurrenceCount: 2 }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(cards()).toHaveLength(0);
      alerts.set('a1', alert('a1', { severity: 'HIGH', occurrenceCount: 2 }));
      await update('a1', 'HIGH', 'WARNING');
      expect(cards()).toHaveLength(1);
      expect(repeatCount()).toBe('×2');
    });

    it('counts once when a new-alert read and an escalation read for the same alert are in flight together', async () => {
      for (const [occurrenceCount, expected] of [[1, null], [2, '×2']] as const) {
        for (const order of ['new first', 'escalation first'] as const) {
          const label = `${order}, occurrenceCount ${occurrenceCount}`;
          cleanup(); mocks.getAlert.mockReset();
          const load = deferred(); const escalation = deferred();
          mocks.getAlert.mockReturnValueOnce(load.promise).mockReturnValueOnce(escalation.promise);
          renderPopups();
          await emit('alert.upserted', 'a1');
          await update('a1', 'CRITICAL', 'HIGH');
          expect(mocks.getAlert).toHaveBeenCalledTimes(2);
          const loaded = alert('a1', { severity: 'HIGH', occurrenceCount });
          const escalated = alert('a1', { occurrenceCount });
          if (order === 'new first') { await load.resolve(loaded); await escalation.resolve(escalated); }
          else { await escalation.resolve(escalated); await load.resolve(loaded); }
          expect(cards(), label).toHaveLength(1);
          expect(cards()[0], label).toHaveAttribute('data-severity', 'CRITICAL');
          // ×N equals the alert's occurrenceCount: never 1 + 1 for the escalation or for the second read.
          expect(repeatCount(), label).toBe(expected);
        }
      }
    });

    it('never lets a stale, older read downgrade an open CRITICAL toast to HIGH', async () => {
      alerts.set('a1', alert('a1', { severity: 'WARNING' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(cards()).toHaveLength(0);
      const toHigh = deferred(); const toCritical = deferred();
      mocks.getAlert.mockReturnValueOnce(toHigh.promise).mockReturnValueOnce(toCritical.promise);
      await update('a1', 'HIGH', 'WARNING');
      await update('a1', 'CRITICAL', 'HIGH');
      await toCritical.resolve(alert('a1', { severity: 'CRITICAL', occurrenceCount: 3 }));
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
      expect(repeatCount()).toBe('×3');
      await toHigh.resolve(alert('a1', { severity: 'HIGH', occurrenceCount: 2 }));
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
      expect(cards()[0]).toHaveAttribute('data-sticky');
      // The stale read is dropped whole: its older count never lowers ×N either.
      expect(repeatCount()).toBe('×3');
    });

    it('never lowers an open toast even when the newest read is less severe', async () => {
      alerts.set('a1', alert('a1'));
      renderPopups();
      await emit('alert.upserted', 'a1');
      alerts.set('a1', alert('a1', { severity: 'HIGH' }));
      await update('a1', 'CRITICAL', 'WARNING');
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
    });

    it('treats only a known previousSeverity string as an escalation: null, missing or unknown is none', async () => {
      alerts.set('a1', alert('a1', { severity: 'WARNING' }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      alerts.set('a1', alert('a1'));
      for (const previousSeverity of [null, undefined, 'LOW', 7]) await emit('alert.updated', 'a1', { change: 'updated', status: 'OPEN', severity: 'CRITICAL', previousSeverity });
      expect(mocks.getAlert).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(0);
    });

    it('reopen path: an alert.upserted that carries a lower previousSeverity is an escalation, even for an alert older than the page', async () => {
      alerts.set('old', alert('old', { firstOccurredAt: '2026-11-28T20:00:00.000Z', lastOccurredAt: '2026-11-28T20:00:00.000Z' }));
      renderPopups();
      await emit('alert.upserted', 'old', { change: 'reopened', status: 'OPEN', severity: 'CRITICAL' });
      expect(cards()).toHaveLength(0);
      await emit('alert.upserted', 'old', { change: 'reopened', status: 'OPEN', severity: 'CRITICAL', previousSeverity: 'WARNING' });
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute('data-severity', 'CRITICAL');
    });

    it('reopen path: a reopen while its toast is open stays one toast, at the restarted count', async () => {
      alerts.set('a1', alert('a1', { occurrenceCount: 3 }));
      renderPopups();
      await emit('alert.upserted', 'a1');
      expect(repeatCount()).toBe('×3');
      alerts.set('a1', alert('a1', { occurrenceCount: 1 }));
      await emit('alert.upserted', 'a1', { change: 'reopened', status: 'OPEN', severity: 'CRITICAL' });
      expect(cards()).toHaveLength(1);
      expect(repeatCount()).toBeNull();
    });
  });
});
