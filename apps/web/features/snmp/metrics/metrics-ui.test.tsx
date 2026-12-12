import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/api/client';
import { ApiRequestError } from '@/lib/api/errors';
import { DeviceMetricsPanel, activeMetricAlerts } from './device-metrics';
import type { DeviceMetrics, MetricTemplate, MetricTemplateSummary } from './metrics-api';
import { TemplateEditor } from './template-editor';
import { MetricTemplatesView } from './templates-view';

vi.mock('@/lib/api/client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/layout/app-shell', () => ({ PageToolbarPortal: ({ children }: { children: ReactNode }) => <>{children}</> }));
const mockedFetch = vi.mocked(apiFetch);
const wrap = (node: ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);

const summary = (patch: Partial<MetricTemplateSummary> = {}): MetricTemplateSummary => ({ id: 'tpl-1', name: 'Switch base', description: null, builtIn: false, builtInKey: null, currentVersion: 3, itemCount: 1, ruleCount: 1, linkedDevices: 0, outdatedDevices: 0, updatedAt: '2026-12-10T10:00:00.000Z', ...patch });
const builtIn = summary({ id: 'tpl-b', name: 'Cisco CPU', builtIn: true, builtInKey: 'cisco-cpu', linkedDevices: 2 });
const template = (patch: Partial<MetricTemplate> = {}): MetricTemplate => ({
  id: 'tpl-1', name: 'Switch base', description: null, builtIn: false, builtInKey: null, currentVersion: 3, updatedAt: '2026-12-10T10:00:00.000Z', createdAt: '2026-12-01T10:00:00.000Z',
  definition: {
    items: [{ key: 'cpu', name: 'CPU', oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.8', valueType: 'GAUGE', unit: '%', intervalMinutes: 5, retentionDays: 7 }],
    rules: [{ key: 'cpu-high', name: 'CPU alto', itemKey: 'cpu', function: 'AVG', windowMinutes: 15, operator: 'GT', threshold: 90, severity: 'WARNING' }],
  },
  versions: [{ version: 3, changeNote: null, createdById: null, createdAt: '2026-12-10T10:00:00.000Z' }],
  links: [],
  ...patch,
});
const deviceMetrics = (patch: Partial<DeviceMetrics> = {}): DeviceMetrics => ({
  deviceId: 'd1', deviceName: 'core-sw-01', snmpConfigured: true, eligible: true,
  links: [{ templateId: 'tpl-1', templateName: 'Switch base', builtIn: false, appliedVersion: 3, currentVersion: 3, outdated: false, overrides: null, lastPropagatedAt: null, lastErrorCode: null }],
  items: [
    { id: 'i1', key: 'cpu', name: 'CPU', oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.8', perInterface: false, valueType: 'GAUGE', unit: '%', scale: 1, intervalMinutes: 5, retentionDays: 7, enabled: true, lastPolledAt: '2026-12-12T10:00:00.000Z', templateId: 'tpl-1', templateName: 'Switch base', overriddenFields: [], status: 'OK',
      instances: [{ instance: '', label: null, adminUp: null, value: 0, lastOutcome: 'OK', lastObservedAt: '2026-12-12T10:00:00.000Z', lastOkAt: '2026-12-12T10:00:00.000Z', status: 'OK' }] },
    { id: 'i2', key: 'temp', name: 'Temperatura', oid: '1.3.6.1.4.1.9.9.13.1.3.1.3', perInterface: false, valueType: 'GAUGE', unit: '°C', scale: 1, intervalMinutes: 5, retentionDays: 7, enabled: true, lastPolledAt: null, templateId: 'tpl-1', templateName: 'Switch base', overriddenFields: [], status: 'NO_DATA', instances: [] },
    { id: 'i3', key: 'fan', name: 'Ventoinha', oid: '1.3.6.1.4.1.9.9.13.1.4.1.3', perInterface: false, valueType: 'GAUGE', unit: 'state', scale: 1, intervalMinutes: 5, retentionDays: 7, enabled: true, lastPolledAt: '2026-12-12T10:00:00.000Z', templateId: 'tpl-1', templateName: 'Switch base', overriddenFields: [], status: 'UNSUPPORTED',
      instances: [{ instance: '', label: null, adminUp: null, value: null, lastOutcome: 'NO_SUCH_OBJECT', lastObservedAt: '2026-12-12T10:00:00.000Z', lastOkAt: null, status: 'UNSUPPORTED' }] },
  ],
  rules: [{ id: 'r1', key: 'cpu-high', name: 'CPU alto', itemKey: 'cpu', function: 'AVG', windowMinutes: 15, operator: 'GT', threshold: 90, recoveryOperator: null, recoveryThreshold: null, noDataMinutes: null, severity: 'WARNING', ignoreAdminDown: false, enabled: true, templateId: 'tpl-1', overriddenFields: ['threshold'],
    states: [{ instance: '', state: 'PROBLEM', since: '2026-12-12T09:00:00.000Z', lastValue: 95, lastEvaluatedAt: '2026-12-12T10:00:00.000Z', alert: { id: 'a1', dedupKey: 'k', status: 'OPEN', severity: 'WARNING' } }] }],
  ...patch,
});
const history = { itemId: 'i1', key: 'cpu', name: 'CPU', unit: '%', instance: null, from: '2026-12-11T10:00:00.000Z', to: '2026-12-12T10:00:00.000Z', resolution: 'RAW', truncated: false, points: [], gaps: [], thresholds: [] };

beforeEach(() => { mockedFetch.mockReset(); });
afterEach(cleanup);

describe('Templates list: role gating', () => {
  const list = () => mockedFetch.mockImplementation(async (url: string) => url === '/api/v1/metrics/templates' ? [summary(), builtIn] : {});

  it('read-only users see the templates but no create, clone, link or delete actions', async () => {
    list();
    wrap(<MetricTemplatesView canWrite={false} canOperate={false} devices={[]} />);
    expect(await screen.findByText('Switch base')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('Acesso só de leitura');
    expect(screen.queryByRole('button', { name: /Novo modelo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Clonar / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ligar .* a equipamentos/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Eliminar / })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver Switch base' })).toBeInTheDocument();
  });

  it('network operators can link templates but not create, clone or delete them', async () => {
    list();
    wrap(<MetricTemplatesView canWrite={false} canOperate devices={[]} />);
    expect(await screen.findByRole('button', { name: 'Ligar Switch base a equipamentos' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('só administradores os editam');
    expect(screen.queryByRole('button', { name: /Novo modelo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Eliminar / })).not.toBeInTheDocument();
  });

  it('admins can create, clone and delete custom templates; built-in templates are clone-only and unlinked deletes need confirmation', async () => {
    list();
    wrap(<MetricTemplatesView canWrite canOperate devices={[]} />);
    expect(await screen.findByRole('button', { name: /Novo modelo/ })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Clonar Cisco CPU' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Eliminar Switch base' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Eliminar Cisco CPU' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Eliminar Switch base' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Eliminar modelo?')).toBeInTheDocument();
    expect(mockedFetch).not.toHaveBeenCalledWith('/api/v1/metrics/templates/tpl-1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('shows an error, not an empty list, when the templates cannot be loaded', async () => {
    mockedFetch.mockRejectedValue(new ApiRequestError('boom', 500, {}));
    wrap(<MetricTemplatesView canWrite canOperate devices={[]} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('O pedido falhou. Tente novamente.');
    expect(screen.queryByText('Ainda não há modelos')).not.toBeInTheDocument();
  });
});

describe('Template editor', () => {
  const editorProps = { templateId: 'tpl-1', devices: [], onBack: () => undefined, onOpen: () => undefined };

  it('is read-only for non-admins: no save, discard or clone', async () => {
    mockedFetch.mockImplementation(async (url: string) => url === '/api/v1/metrics/templates/tpl-1' ? template() : {});
    wrap(<TemplateEditor {...editorProps} canWrite={false} canOperate={false} />);
    expect(await screen.findByDisplayValue('Switch base')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /Guardar v/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Descartar/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Clonar$/ })).not.toBeInTheDocument();
  });

  it('keeps built-in templates read-only for admins and offers Clone instead', async () => {
    mockedFetch.mockImplementation(async (url: string) => url === '/api/v1/metrics/templates/tpl-1' ? template({ builtIn: true, builtInKey: 'cisco-cpu' }) : {});
    wrap(<TemplateEditor {...editorProps} canWrite canOperate />);
    expect(await screen.findByText('Modelo incorporado: só de leitura. Clone-o para o alterar.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Clonar/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Guardar v/ })).not.toBeInTheDocument();
  });

  it('saves with expectedVersion and, on a version conflict, explains it and reloads the latest version', async () => {
    let current = template();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    mockedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === '/api/v1/metrics/templates/tpl-1' && init?.method === 'PUT') throw new ApiRequestError('conflict', 409, { code: 'METRIC_TEMPLATE_VERSION_CONFLICT', details: { currentVersion: 4 } });
      if (url === '/api/v1/metrics/templates/tpl-1') return current;
      return {};
    });
    wrap(<TemplateEditor {...editorProps} canWrite canOperate />);
    const name = await screen.findByDisplayValue('Switch base');
    const save = screen.getByRole('button', { name: /Guardar v3/ });
    expect(save).toBeDisabled();
    fireEvent.change(name, { target: { value: 'Switch base 2' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Outra pessoa guardou entretanto a v4');
    const sent = calls.find((call) => call.init?.method === 'PUT');
    expect(JSON.parse(String(sent?.init?.body))).toMatchObject({ expectedVersion: 3, name: 'Switch base 2' });

    current = template({ name: 'Switch base (Ana)', currentVersion: 4 });
    fireEvent.click(within(alert).getByRole('button', { name: /Recarregar/ }));
    expect(await screen.findByDisplayValue('Switch base (Ana)')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Outra pessoa guardou/)).not.toBeInTheDocument());
  });

  it('shows the not-found error when the template no longer exists', async () => {
    mockedFetch.mockRejectedValue(new ApiRequestError('gone', 404, { code: 'METRIC_TEMPLATE_NOT_FOUND' }));
    wrap(<TemplateEditor {...editorProps} canWrite canOperate />);
    expect(await screen.findByText('O modelo já não existe.')).toBeInTheDocument();
  });
});

describe('Device Metrics tab', () => {
  const device = (metrics: DeviceMetrics) => mockedFetch.mockImplementation(async (url: string) => {
    if (url === '/api/v1/metrics/devices/d1') return metrics;
    if (url === '/api/v1/metrics/templates') return [summary(), builtIn];
    if (url.startsWith('/api/v1/metrics/devices/d1/items/')) return history;
    return {};
  });

  it('read-only users see items, rules and state cards but no link, override, reset or unlink controls', async () => {
    device(deviceMetrics());
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    expect(await screen.findByText('Valor medido zero')).toBeInTheDocument();
    expect(screen.getByText('Só administradores e operadores de rede podem ligar modelos e ajustar itens e regras.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Ligar modelo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ajustar / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Repor / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Desligar modelo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Intervalo/ })).not.toBeInTheDocument();
  });

  it('operators get the joined link control, which explains why it is disabled, and unlinking asks first', async () => {
    device(deviceMetrics());
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    const group = await screen.findByRole('group', { name: 'Ligar modelo' });
    const link = within(group).getByRole('button', { name: 'Ligar' });
    await waitFor(() => expect(link).toHaveAttribute('aria-disabled', 'true'));
    expect(link).toHaveAccessibleDescription('Escolha primeiro um modelo.');
    fireEvent.click(link);
    expect(mockedFetch).not.toHaveBeenCalledWith(expect.stringContaining('/links'), expect.anything());
    expect(screen.getAllByRole('button', { name: /^Ajustar / }).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Desligar modelo Switch base' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Desligar modelo?')).toBeInTheDocument();
    expect(mockedFetch).not.toHaveBeenCalledWith(expect.stringContaining('/links/d1'), expect.objectContaining({ method: 'DELETE' }));
  });

  it('tells a measured zero, missing data and collection errors apart', async () => {
    device(deviceMetrics());
    const { container } = wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    await screen.findByText('Valor medido zero');
    const cards = [...container.querySelectorAll('.metrics-state-card')];
    expect(cards.map((card) => card.getAttribute('data-tone'))).toEqual(['blue', 'amber', 'red']);
    expect(cards[0]).toHaveTextContent('O equipamento respondeu com 0');
    expect(cards[1]).toHaveTextContent('Sem dados');
    expect(cards[2]).toHaveTextContent('Erro de recolha');
    expect(activeMetricAlerts(deviceMetrics())).toBe(1);
  });

  it('explains a load failure instead of showing an empty tab', async () => {
    mockedFetch.mockRejectedValue(new ApiRequestError('boom', 500, {}));
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    expect(await screen.findByText('O pedido falhou. Tente novamente.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Ligar modelo' })).not.toBeInTheDocument();
  });

  it('shows a history error inside the chart card', async () => {
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/v1/metrics/devices/d1') return deviceMetrics();
      if (url.startsWith('/api/v1/metrics/devices/d1/items/')) throw new ApiRequestError('boom', 500, {});
      return [];
    });
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('O pedido falhou. Tente novamente.');
  });
});
