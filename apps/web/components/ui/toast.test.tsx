import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_VISIBLE_TOASTS, ToastProvider, useToast, type ToastInput } from './toast';

let api: ReturnType<typeof useToast>;
const keep = (value: ReturnType<typeof useToast>) => { api = value; };
function Capture() { const toast = useToast(); useEffect(() => keep(toast), [toast]); return null; }
const renderProvider = () => render(<ToastProvider><Capture /></ToastProvider>);
const region = () => screen.getByRole('region', { name: 'Notificações' });
const cards = () => [...document.querySelectorAll<HTMLElement>('.toast')];
const notify = (input: ToastInput) => act(() => { api.notify(input); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('ToastProvider', () => {
  it('keeps the old call API: success/warning/error with the kind minimums (5/10/15 s)', () => {
    renderProvider();
    act(() => { api.success('Guardar', 'Guardado'); api.warning('Sync', 'Parcial'); api.error('Apagar', 'Falhou', 1_000); });
    expect(cards().map((card) => card.dataset.kind)).toEqual(['error', 'warning', 'success']);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(cards().map((card) => card.dataset.kind)).toEqual(['error', 'warning']);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(cards().map((card) => card.dataset.kind)).toEqual(['error']);
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(cards()).toHaveLength(0);
  });

  it('pauses every countdown while hovered, and resumes with the time left', () => {
    renderProvider();
    act(() => { api.success('Guardar', 'Guardado'); });
    act(() => { vi.advanceTimersByTime(3_000); });
    fireEvent.pointerEnter(region());
    expect(cards()[0]).toHaveAttribute('data-paused');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(cards()).toHaveLength(1);
    fireEvent.pointerLeave(region());
    expect(cards()[0]).not.toHaveAttribute('data-paused');
    act(() => { vi.advanceTimersByTime(1_900); });
    expect(cards()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(200); });
    expect(cards()).toHaveLength(0);
  });

  it('pauses while focus is inside the stack and while the tab is hidden', () => {
    renderProvider();
    act(() => { api.success('Guardar', 'Guardado'); });
    const close = screen.getByRole('button', { name: 'Fechar notificação' });
    act(() => { close.focus(); });
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(cards()).toHaveLength(1);
    act(() => { close.blur(); });

    let visibility: DocumentVisibilityState = 'hidden';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(cards()[0]).toHaveAttribute('data-paused');
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(cards()).toHaveLength(1);
    visibility = 'visible';
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(cards()).toHaveLength(0);
  });

  it(`shows at most ${MAX_VISIBLE_TOASTS}, newest first, with a "+N more" row that expands`, () => {
    renderProvider();
    act(() => { for (const n of [1, 2, 3, 4, 5]) api.info(`T${n}`, 'x'); });
    expect(cards().map((card) => card.querySelector('.toast-title')?.textContent)).toEqual(['Informação: T5', 'Informação: T4', 'Informação: T3']);
    const more = screen.getByRole('button', { name: '+2 mais' });
    fireEvent.click(more);
    expect(cards()).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'Mostrar menos' }));
    expect(cards()).toHaveLength(3);
  });

  it('folds a duplicate into one toast with ×2 and restarts its timer', () => {
    renderProvider();
    act(() => { api.success('Guardar', 'Guardado'); });
    act(() => { vi.advanceTimersByTime(4_000); });
    act(() => { api.success('Guardar', 'Guardado'); });
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toHaveTextContent('×2');
    act(() => { vi.advanceTimersByTime(4_000); });
    expect(cards()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(cards()).toHaveLength(0);
  });

  it('announces through one polite and one assertive region; the visible cards carry no live role', () => {
    renderProvider();
    act(() => { api.success('Guardar', 'Guardado'); api.error('Apagar', 'Falhou'); });
    expect(screen.getByRole('status')).toHaveTextContent('Sucesso. Guardar. Guardado');
    expect(screen.getByRole('alert')).toHaveTextContent('Erro. Apagar. Falhou');
    expect(document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(2);
    for (const card of cards()) expect(card).not.toHaveAttribute('role');
  });

  it('closes the newest toast on Escape from inside the stack', () => {
    renderProvider();
    act(() => { api.info('Old', 'x'); api.info('New', 'y'); });
    fireEvent.keyDown(screen.getAllByRole('button', { name: 'Fechar notificação' })[1], { key: 'Escape' });
    expect(cards().map((card) => card.querySelector('.toast-title')?.textContent)).toEqual(['Informação: Old']);
  });

  it('renders an alert toast with severity, meta and actions; CRITICAL is sticky, HIGH lasts 30 s', () => {
    const acknowledge = vi.fn();
    renderProvider();
    notify({ kind: 'alert', severity: 'CRITICAL', severityLabel: 'Crítico', operation: 'Interface down', message: 'Gi0/1', meta: 'Lisboa DC · core-sw-01', action: { label: 'Open alert', href: '/alertas' }, secondary: { label: 'Acknowledge', onClick: acknowledge } });
    notify({ kind: 'alert', severity: 'HIGH', operation: 'CPU 95%' });
    const [high, critical] = cards();
    expect(critical.dataset.severity).toBe('CRITICAL');
    expect(critical).toHaveAttribute('data-sticky');
    expect(critical.querySelector('.toast-progress')).toBeNull();
    expect(critical).toHaveTextContent('Crítico');
    expect(critical.querySelector('.toast-meta')).toHaveTextContent('Lisboa DC · core-sw-01');
    expect(screen.getByRole('link', { name: 'Open alert' })).toHaveAttribute('href', '/alertas');
    expect(screen.getByRole('alert')).toHaveTextContent('Alerta. Crítico. Interface down. Gi0/1');
    expect(high.dataset.severity).toBe('HIGH');

    act(() => { vi.advanceTimersByTime(29_000); });
    expect(cards()).toHaveLength(2);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(cards()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    expect(cards()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(cards()).toHaveLength(0);
  });

  it('clears its timers on dismiss and unmount', () => {
    const clear = vi.spyOn(window, 'clearTimeout');
    const view = renderProvider();
    act(() => { api.success('A', 'a'); api.success('B', 'b'); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Fechar notificação' })[0]);
    expect(clear).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hides the empty region', () => {
    renderProvider();
    expect(document.querySelector('.toast-region')).toHaveAttribute('hidden');
  });

  it('throws a developer error outside a provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Capture />)).toThrow('useToast must be used inside a ToastProvider');
  });
});
