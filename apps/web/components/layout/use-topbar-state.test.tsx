import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOTIFICATIONS_CHANGED } from '@/features/profile/api';
import { EVENT_COALESCE_MS, TOPBAR_SAFETY_REFRESH_MS, useTopbarState } from './use-topbar-state';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), events: vi.fn() }));

vi.mock('@/lib/api/client', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('@/features/operations/use-operational-events', () => ({ useOperationalEvents: mocks.events }));

const state = { environment: { state: 'OPERATIONAL', services: [] }, alerts: [{ id: 'a1', severity: 'WARNING', title: 'Link', detail: 'x', href: '/alertas', occurredAt: '2026-11-20T00:00:00.000Z' }], processes: [], updatedAt: '2026-11-27T00:00:00.000Z' };

type EventsOptions = { fallback: () => unknown; onEvent: (event: { event: string; data: unknown }) => void };
const lastEvents = () => mocks.events.mock.calls.at(-1)![0] as EventsOptions;

function setup(onAlertEvent?: (alertId: string) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useTopbarState({ onAlertEvent }), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('useTopbarState', () => {
  it('returns the topbar state from GET /api/v1/dashboard/topbar-state', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const { result } = setup();
    await waitFor(() => expect(result.current.alerts.map((alert) => alert.id)).toEqual(['a1']));
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/v1/dashboard/topbar-state');
  });

  it('shows the unavailable state, without retrying, when the request fails', async () => {
    mocks.apiFetch.mockRejectedValue(new Error('down'));
    const { result } = setup();
    expect(result.current.environment.state).toBe('UNAVAILABLE');
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    expect(result.current.alerts[0].id).toBe('environment-unavailable');
  });

  it('reloads when notifications change, but not on window focus', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const { result } = setup();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    const before = mocks.apiFetch.mock.calls.length;
    act(() => { window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED)); });
    await waitFor(() => expect(mocks.apiFetch.mock.calls.length).toBe(before + 1));
    act(() => { window.dispatchEvent(new Event('focus')); });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.apiFetch.mock.calls.length).toBe(before + 1);
  });

  it('heartbeats never cause a request; only the 60 s safety refresh does, and not in a hidden tab', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    mocks.apiFetch.mockResolvedValue(state);
    setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    // heartbeats every 15 s for just under a minute: no request
    for (let second = 15; second < 60; second += 15) {
      act(() => { lastEvents().onEvent({ event: 'heartbeat', data: { pubSubAvailable: true } }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    }
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    // the minute is up: one safety refresh
    await act(async () => { await vi.advanceTimersByTimeAsync(TOPBAR_SAFETY_REFRESH_MS - 45_000); });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    // hidden tab: paused
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * TOPBAR_SAFETY_REFRESH_MS); });
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });

  it('passes an operational event alert id to onAlertEvent and loads a fresh state', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const onAlertEvent = vi.fn();
    const { result } = setup(onAlertEvent);
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    const before = mocks.apiFetch.mock.calls.length;
    act(() => { lastEvents().onEvent({ event: 'alert.upserted', data: { alertId: 'a1' } }); });
    expect(onAlertEvent).toHaveBeenCalledWith('a1');
    await waitFor(() => expect(mocks.apiFetch.mock.calls.length).toBe(before + 1));
    act(() => { lastEvents().onEvent({ event: 'alert.updated', data: null }); });
    expect(onAlertEvent).toHaveBeenCalledTimes(1);
  });

  it('folds a burst of events into one request', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const { result } = setup();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    const before = mocks.apiFetch.mock.calls.length;
    act(() => { for (const id of ['a1', 'a2', 'a3', 'a4']) lastEvents().onEvent({ event: 'alert.upserted', data: { alertId: id } }); });
    await waitFor(() => expect(mocks.apiFetch.mock.calls.length).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, EVENT_COALESCE_MS + 50));
    expect(mocks.apiFetch.mock.calls.length).toBe(before + 1);
  });

  it('skips the connect snapshot right after loading, but catches up on a later one', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const { result } = setup();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    const before = mocks.apiFetch.mock.calls.length;
    act(() => { lastEvents().onEvent({ event: 'snapshot', data: {} }); });
    await new Promise((resolve) => setTimeout(resolve, EVENT_COALESCE_MS + 50));
    expect(mocks.apiFetch.mock.calls.length).toBe(before);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    act(() => { lastEvents().onEvent({ event: 'snapshot', data: {} }); });
    await waitFor(() => expect(mocks.apiFetch.mock.calls.length).toBe(before + 1));
  });

  it('uses the topbar state as the events fallback poll', async () => {
    mocks.apiFetch.mockResolvedValue(state);
    const { result } = setup();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    await expect(lastEvents().fallback()).resolves.toMatchObject({ alerts: [{ id: 'a1' }] });
  });
});
