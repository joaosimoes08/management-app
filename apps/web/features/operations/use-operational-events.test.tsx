import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setApiTokenProvider } from '@/lib/api/client';
import { openOperationalStreamCount, reconnectDelay, STREAM_STALL_MS, useOperationalEvents } from './use-operational-events';

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ authenticated: true }) }));
vi.mock('@/lib/runtime-config', () => ({ getPublicRuntimeConfig: () => ({ apiUrl: 'http://api' }) }));

let push: (text: string) => void;
let drop: () => void;
const fetchMock = vi.fn();
const authorizationOf = (call: unknown[]) => ((call[1] as RequestInit).headers as Record<string, string>).Authorization;

beforeEach(() => {
  fetchMock.mockImplementation((_url: string, init: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => controller.enqueue(new TextEncoder().encode(text));
        drop = () => controller.close();
        init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  setApiTokenProvider(async () => 'token');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); fetchMock.mockReset(); setApiTokenProvider(null); });

function Subscriber({ onEvent }: { onEvent: (name: string) => void }) {
  useOperationalEvents({ onEvent: (event) => onEvent(event.event) });
  return null;
}

describe('useOperationalEvents', () => {
  it('shares one stream between subscribers and closes it when the last one leaves', async () => {
    const first = vi.fn(); const second = vi.fn();
    const view = render(<><Subscriber onEvent={first} /><Subscriber onEvent={second} /></>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('http://api/api/v1/operations/events', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token', Accept: 'text/event-stream' }), cache: 'no-store' }));
    await act(async () => { push('event: alert.upserted\ndata: {"alertId":"a"}\n\n'); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(first).toHaveBeenCalledWith('alert.upserted');
    expect(second).toHaveBeenCalledWith('alert.upserted');
    expect(openOperationalStreamCount()).toBe(1);
    view.unmount();
    expect(openOperationalStreamCount()).toBe(0);
  });

  it('reconnects with the fresh token after the token was refreshed while the stream was open', async () => {
    // With no jitter the first reconnect waits 500 ms: run it at once; every other timer keeps its delay.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, 'setTimeout').mockImplementation(((handler: () => void, delay?: number) => realSetTimeout(handler, delay === reconnectDelay(0) ? 0 : delay)) as typeof window.setTimeout);
    let current = 'token-A';
    setApiTokenProvider(async () => current);
    const onEvent = vi.fn();
    const view = render(<Subscriber onEvent={onEvent} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(authorizationOf(fetchMock.mock.calls[0])).toBe('Bearer token-A');

    // Token A expires and the provider now hands out B; the open stream is not torn down for it.
    current = 'token-B';
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The server drops the stream: the reconnect must ask for a token again and send B.
    await act(async () => { drop(); await new Promise((resolve) => setTimeout(resolve, 10)); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(authorizationOf(fetchMock.mock.calls[1])).toBe('Bearer token-B');
    expect(openOperationalStreamCount()).toBe(1);
    view.unmount();
    expect(openOperationalStreamCount()).toBe(0);
  });

  it('backs off reconnects 1, 2, 4… up to 30 s, with jitter in the upper half', () => {
    expect([0, 1, 2, 3, 4, 5, 8].map((attempt) => reconnectDelay(attempt, () => 1))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect([0, 1, 5].map((attempt) => reconnectDelay(attempt, () => 0))).toEqual([500, 1_000, 15_000]);
  });

  it('polls the fallback only while the stream is down and the tab is visible, catching up when shown', async () => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('offline'));
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const fallback = vi.fn().mockResolvedValue('ok');
    function Poller() { useOperationalEvents({ fallback, intervalMs: 40 }); return null; }
    const view = render(<Poller />);
    await waitFor(() => expect(fallback).toHaveBeenCalled());
    visibility = 'hidden';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    const hiddenCalls = fallback.mock.calls.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
    expect(fallback.mock.calls.length).toBe(hiddenCalls);
    visibility = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(fallback.mock.calls.length).toBe(hiddenCalls + 1);
    view.unmount();
  });
  it('drops a stream that goes silent for the stall window, polls the fallback once and reconnects; heartbeats keep it alive', async () => {
    // The stall window runs in 600 ms (wide enough for a loaded test run) and the first reconnect at once; every other timer keeps its delay.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, 'setTimeout').mockImplementation(((handler: () => void, delay?: number) => realSetTimeout(handler, delay === STREAM_STALL_MS ? 600 : delay === reconnectDelay(0) ? 0 : delay)) as typeof window.setTimeout);
    const fallback = vi.fn().mockResolvedValue('ok');
    const events: string[] = [];
    function Watcher() { useOperationalEvents({ fallback, onEvent: (event) => events.push(event.event) }); return null; }
    const view = render(<Watcher />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Heartbeats every 30 ms for 150 ms: the stream is alive, nothing is polled or reopened.
    for (let beat = 0; beat < 5; beat += 1) {
      await act(async () => { push('event: heartbeat\ndata: {"pubSubAvailable":true}\n\n'); await new Promise((resolve) => setTimeout(resolve, 30)); });
    }
    expect(events.filter((name) => name === 'heartbeat')).toHaveLength(5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    // Then silence: after the stall window the connection is dropped, the fallback runs once and the stream reopens.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The new connection answers at once, so it is not dropped in turn.
    await act(async () => { push('event: heartbeat\ndata: {"pubSubAvailable":true}\n\n'); await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(openOperationalStreamCount()).toBe(1);
    view.unmount();
    expect(openOperationalStreamCount()).toBe(0);
  });
});
