import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '@/lib/api/client';
import { ApiRequestError } from '@/lib/api/errors';
import { DeviceMetricsPanel, activeMetricAlerts } from './device-metrics';
import { MetricHistoryChart, niceTicks } from './metric-history-chart';
import type { DeviceMetrics, MetricHistory, MetricTemplate, MetricTemplateSummary } from './metrics-api';
import { TemplateEditor } from './template-editor';
import { MetricTemplatesView } from './templates-view';

vi.mock('@/lib/api/client', () => ({ apiFetch: vi.fn() }));
vi.mock('@/components/layout/app-shell', () => ({ PageToolbarPortal: ({ children }: { children: ReactNode }) => <>{children}</> }));
const mockedFetch = vi.mocked(apiFetch);
const wrap = (node: ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);

const summary = (patch: Partial<MetricTemplateSummary> = {}): MetricTemplateSummary => ({ id: 'tpl-1', name: 'Switch base', description: null, builtIn: false, builtInKey: null, currentVersion: 3, revision: 5, itemCount: 1, ruleCount: 1, linkedDevices: 0, outdatedDevices: 0, updatedAt: '2026-12-10T10:00:00.000Z', ...patch });
const builtIn = summary({ id: 'tpl-b', name: 'Cisco CPU', builtIn: true, builtInKey: 'cisco-cpu', linkedDevices: 2 });
const template = (patch: Partial<MetricTemplate> = {}): MetricTemplate => ({
  id: 'tpl-1', name: 'Switch base', description: null, builtIn: false, builtInKey: null, currentVersion: 3, revision: 5, updatedAt: '2026-12-10T10:00:00.000Z', createdAt: '2026-12-01T10:00:00.000Z',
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
  links: [{ templateId: 'tpl-1', templateName: 'Switch base', builtIn: false, appliedVersion: 3, currentVersion: 3, outdated: false, overrides: null, lastPropagatedAt: null, status: 'OK', lastErrorCode: null }],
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
  it('explains a blocked Delete through its accessible description, not a tooltip', async () => {
    mockedFetch.mockImplementation(async (url: string) => url === '/api/v1/metrics/templates' ? [summary({ linkedDevices: 1 })] : {});
    wrap(<MetricTemplatesView canWrite canOperate devices={[]} />);
    const del = await screen.findByRole('button', { name: 'Eliminar Switch base' });
    expect(del).not.toHaveAttribute('title');
    expect(del).toHaveAccessibleDescription('Desligue todos os equipamentos antes de eliminar.');
  });

  it('shows already-linked devices in the apply dialog as disabled and marked Already linked', async () => {
    const link = { deviceId: 'd1', device: { id: 'd1', name: 'core-sw-01', type: 'SWITCH', managementIp: null, siteId: null }, appliedVersion: 3, outdated: false, overrides: null, overrideCount: 0, lastPropagatedAt: null, status: 'OK' as const, lastErrorCode: null, linkedAt: '2026-12-10T10:00:00.000Z' };
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/v1/metrics/templates') return [summary({ linkedDevices: 1 })];
      if (url === '/api/v1/metrics/templates/tpl-1') return template({ links: [link] });
      return {};
    });
    wrap(<MetricTemplatesView canWrite canOperate devices={[{ id: 'd1', name: 'core-sw-01' }, { id: 'd2', name: 'edge-sw-02' }]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ligar Switch base a equipamentos' }));
    const dialog = await screen.findByRole('dialog');
    const linked = within(dialog).getByRole('checkbox', { name: /core-sw-01/ });
    await waitFor(() => expect(linked).toBeChecked());
    expect(linked).toBeDisabled();
    expect(linked).toHaveAccessibleDescription('Já ligado');
    const free = within(dialog).getByRole('checkbox', { name: /edge-sw-02/ });
    expect(free).toBeEnabled();
    expect(free).not.toBeChecked();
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

  it('on a version conflict keeps the typed draft; Keep editing conflicts again, Load latest confirms before reloading', async () => {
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
    let banner = await screen.findByRole('alert');
    expect(banner).toHaveAccessibleName('Alguém guardou uma versão mais recente.');
    expect(banner).toHaveTextContent('Outra pessoa guardou entretanto a v4');
    expect(screen.getByDisplayValue('Switch base 2')).toBeInTheDocument();
    const puts = () => calls.filter((call) => call.init?.method === 'PUT');
    expect(JSON.parse(String(puts()[0]?.init?.body))).toMatchObject({ expectedVersion: 3, name: 'Switch base 2' });

    // Keep editing: banner closes, draft stays, the next save conflicts again.
    fireEvent.click(within(banner).getByRole('button', { name: 'Continuar a editar' }));
    await waitFor(() => expect(screen.queryByText(/Alguém guardou/)).not.toBeInTheDocument());
    expect(screen.getByDisplayValue('Switch base 2')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Switch base 2'), { target: { value: 'Switch base 3' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar v3/ }));
    banner = await screen.findByRole('alert');
    expect(puts()).toHaveLength(2);
    expect(JSON.parse(String(puts()[1]?.init?.body))).toMatchObject({ expectedVersion: 3, name: 'Switch base 3' });
    expect(screen.getByDisplayValue('Switch base 3')).toBeInTheDocument();

    // Load latest: asks first; cancelling keeps the draft, confirming reloads.
    current = template({ name: 'Switch base (Ana)', currentVersion: 4 });
    fireEvent.click(within(banner).getByRole('button', { name: 'Carregar a mais recente' }));
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('As alterações não guardadas serão perdidas.');
    fireEvent.click(within(dialog).getByRole('button', { name: /Cancelar/ }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.getByDisplayValue('Switch base 3')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Carregar a mais recente' }));
    dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Carregar a mais recente' }));
    expect(await screen.findByDisplayValue('Switch base (Ana)')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Alguém guardou/)).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Guardar v4/ })).toBeDisabled();
  });

  it('sends the version the draft was loaded from as expectedVersion, even after the template is refetched mid-edit', async () => {
    let current = template();
    const puts: RequestInit[] = [];
    mockedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/metrics/templates/tpl-1' && init?.method === 'PUT') { puts.push(init); throw new ApiRequestError('conflict', 409, { code: 'METRIC_TEMPLATE_VERSION_CONFLICT', details: { currentVersion: 4 } }); }
      if (url === '/api/v1/metrics/templates/tpl-1') return current;
      return {};
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><TemplateEditor {...editorProps} canWrite canOperate /></QueryClientProvider>);
    fireEvent.change(await screen.findByDisplayValue('Switch base'), { target: { value: 'Switch base B' } });
    // Someone else saves v4; a background refetch brings it in while this draft is open.
    current = template({ currentVersion: 4, description: 'Saved in tab A' });
    await client.refetchQueries();
    await waitFor(() => expect(mockedFetch.mock.calls.filter(([url]) => url === '/api/v1/metrics/templates/tpl-1').length).toBeGreaterThan(1));
    expect(screen.getByDisplayValue('Switch base B')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar v/ }));
    await screen.findByRole('alert');
    expect(JSON.parse(String(puts[0]?.body))).toMatchObject({ expectedVersion: 3, name: 'Switch base B' });
  });

  it('sends the revision the draft was loaded from as expectedRevision, so a description-only save in another tab is detected', async () => {
    let current = template();
    const puts: RequestInit[] = [];
    mockedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/metrics/templates/tpl-1' && init?.method === 'PUT') { puts.push(init); throw new ApiRequestError('conflict', 409, { code: 'METRIC_TEMPLATE_VERSION_CONFLICT', details: { currentVersion: 3, revision: 6 } }); }
      if (url === '/api/v1/metrics/templates/tpl-1') return current;
      return {};
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><TemplateEditor {...editorProps} canWrite canOperate /></QueryClientProvider>);
    fireEvent.change(await screen.findByDisplayValue('Switch base'), { target: { value: 'Switch base B' } });
    // Tab A saves only the description: same version (3), new revision (6); a refetch brings it in mid-edit.
    current = template({ revision: 6, description: 'Saved in tab A' });
    await client.refetchQueries();
    await waitFor(() => expect(mockedFetch.mock.calls.filter(([url]) => url === '/api/v1/metrics/templates/tpl-1').length).toBeGreaterThan(1));
    fireEvent.click(screen.getByRole('button', { name: /Guardar/ }));
    expect(await screen.findByText(/Alguém guardou/)).toBeInTheDocument();
    expect(JSON.parse(String(puts[0]?.body))).toMatchObject({ expectedVersion: 3, expectedRevision: 5, name: 'Switch base B' });
  });

  it('keeps the loaded template as the baseline after a mid-edit refetch: Save label, dirty state and the PUT body use the loaded version', async () => {
    let current = template();
    const puts: RequestInit[] = [];
    mockedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/metrics/templates/tpl-1' && init?.method === 'PUT') { puts.push(init); throw new ApiRequestError('conflict', 409, { code: 'METRIC_TEMPLATE_VERSION_CONFLICT', details: { currentVersion: 5 } }); }
      if (url === '/api/v1/metrics/templates/tpl-1') return current;
      return {};
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><TemplateEditor {...editorProps} canWrite canOperate /></QueryClientProvider>);
    const name = await screen.findByDisplayValue('Switch base');
    fireEvent.change(name, { target: { value: 'Switch base B' } });
    expect(screen.getByRole('button', { name: /Guardar v3/ })).toBeEnabled();
    // Someone else saves v5 (new definition and description); a background refetch brings it in while this draft is open.
    const other = template();
    current = template({ currentVersion: 5, revision: 9, description: 'Saved in tab A', definition: { ...other.definition, rules: [{ ...other.definition.rules[0], threshold: 70 }] } });
    await client.refetchQueries();
    await waitFor(() => expect(mockedFetch.mock.calls.filter(([url]) => url === '/api/v1/metrics/templates/tpl-1').length).toBeGreaterThan(1));
    // Label follows the loaded version (v3, name-only change), not the refetched one (v5/v6).
    expect(screen.getByRole('button', { name: /Guardar v3/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Guardar v[56]/ })).not.toBeInTheDocument();
    // Typing the loaded name back makes the draft clean again: dirty compares with the loaded template, not the refetched one.
    fireEvent.change(screen.getByDisplayValue('Switch base B'), { target: { value: 'Switch base' } });
    expect(screen.getByRole('button', { name: /Guardar v3/ })).toBeDisabled();
    expect(screen.queryByText('Não guardado')).not.toBeInTheDocument();
    // Edit again and save: the body is relative to the loaded state (no definition, no refetched description).
    fireEvent.change(screen.getByDisplayValue('Switch base'), { target: { value: 'Switch base C' } });
    expect(screen.getByText('Não guardado')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Guardar v3/ }));
    await screen.findByRole('alert');
    const body = JSON.parse(String(puts[0]?.body));
    expect(body).toMatchObject({ expectedVersion: 3, expectedRevision: 5, name: 'Switch base C' });
    expect(body.definition).toBeUndefined();
    expect(body.description).toBeUndefined();
  });

  it('shows the not-found error when the template no longer exists', async () => {
    mockedFetch.mockRejectedValue(new ApiRequestError('gone', 404, { code: 'METRIC_TEMPLATE_NOT_FOUND' }));
    wrap(<TemplateEditor {...editorProps} canWrite canOperate />);
    expect(await screen.findByText('O modelo já não existe.')).toBeInTheDocument();
  });
});

describe('Device Metrics tab', () => {
  const device = (metrics: DeviceMetrics) => mockedFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/metrics/devices/d1' || init?.method === 'PATCH') return metrics;
    if (url === '/api/v1/metrics/templates') return [summary(), builtIn];
    if (url.startsWith('/api/v1/metrics/devices/d1/items/')) return history;
    return {};
  });

  it('read-only users see items, rules and state cards but no link, override, reset or unlink controls', async () => {
    device(deviceMetrics());
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    expect(await screen.findByText('Valor medido zero')).toBeInTheDocument();
    expect(screen.getByText('Só administradores e operadores de rede podem ligar modelos e ajustar itens e regras.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ligar modelo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Ajustar / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Repor / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Desligar modelo/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Intervalo/ })).not.toBeInTheDocument();
  });

  it('operators get a visible Link template button that opens a labelled picker; Link explains why it waits for a choice', async () => {
    device(deviceMetrics());
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    const open = await screen.findByRole('button', { name: 'Ligar modelo' });
    await waitFor(() => expect(open).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(open);
    const dialog = await screen.findByRole('dialog', { name: 'Ligar modelo' });
    const submit = within(dialog).getByRole('button', { name: 'Ligar' });
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    expect(submit).toHaveAccessibleDescription('Escolha primeiro um modelo.');
    fireEvent.click(submit);
    expect(mockedFetch).not.toHaveBeenCalledWith(expect.stringContaining('/links'), expect.anything());
    const picker = within(dialog).getByRole('combobox', { name: 'Modelo a ligar' });
    expect(within(picker).queryByRole('option', { name: /Switch base/ })).not.toBeInTheDocument();
    fireEvent.change(picker, { target: { value: 'tpl-b' } });
    expect(submit).not.toHaveAttribute('aria-disabled');
    fireEvent.click(submit);
    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/api/v1/metrics/templates/tpl-b/links', expect.objectContaining({ method: 'POST', body: JSON.stringify({ deviceIds: ['d1'] }) })));
  });

  it('keeps the Link template button visible but explains why it is disabled once every template is linked', async () => {
    device(deviceMetrics({ links: [deviceMetrics().links[0], { ...deviceMetrics().links[0], templateId: 'tpl-b', templateName: 'Cisco CPU', builtIn: true }] }));
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    const open = await screen.findByRole('button', { name: 'Ligar modelo' });
    await waitFor(() => expect(open).toHaveAttribute('aria-disabled', 'true'));
    expect(open).toHaveAccessibleDescription('Todos os modelos já estão ligados');
    fireEvent.click(open);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('says the templates are loading or failed, with a retry, instead of claiming every template is linked', async () => {
    let fail = true;
    mockedFetch.mockImplementation(async (url: string) => {
      if (url === '/api/v1/metrics/devices/d1') return deviceMetrics();
      if (url === '/api/v1/metrics/templates') { if (fail) throw new ApiRequestError('boom', 500, {}); return [summary(), builtIn]; }
      if (url.startsWith('/api/v1/metrics/devices/d1/items/')) return history;
      return {};
    });
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    const open = await screen.findByRole('button', { name: 'Ligar modelo' });
    expect(open).toHaveAccessibleDescription(/A carregar modelos|Não foi possível carregar os modelos/);
    await waitFor(() => expect(open).toHaveAccessibleDescription('Não foi possível carregar os modelos.'));
    expect(screen.queryByText('Todos os modelos já estão ligados')).not.toBeInTheDocument();
    fail = false;
    const retry = await screen.findByRole('button', { name: 'Tentar novamente' });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ligar modelo' })).not.toHaveAttribute('aria-disabled'));
    expect(screen.queryByRole('button', { name: 'Tentar novamente' })).not.toBeInTheDocument();
  });

  it('labels template chips: Built-in, the newer version ready to propagate, the override count and an unlink button with a tooltip that asks first', async () => {
    device(deviceMetrics({ links: [{ templateId: 'tpl-b', templateName: 'Cisco CPU', builtIn: true, appliedVersion: 4, currentVersion: 5, outdated: true, overrides: { items: { cpu: { intervalMinutes: 10 } }, rules: { 'cpu-high': { threshold: 80 } } }, lastPropagatedAt: null, status: 'OK', lastErrorCode: null }] }));
    const { container } = wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    await screen.findByText('Cisco CPU', { selector: '.metrics-template-chip strong' });
    const chip = container.querySelector('.metrics-template-chip')!;
    expect(chip).toHaveTextContent('Incorporado');
    expect(chip).toHaveTextContent('v4');
    expect(chip).toHaveTextContent('v5 pronta a propagar');
    expect(chip).toHaveTextContent('2 ajustes');
    expect(chip).not.toHaveTextContent('disponível');
    const unlink = within(chip as HTMLElement).getByRole('button', { name: 'Desligar modelo Cisco CPU' });
    expect(unlink.parentElement!.querySelector('.metrics-tip-text')).toHaveTextContent('Desligar');
    fireEvent.click(unlink);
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
    expect(screen.queryByRole('button', { name: 'Ligar modelo' })).not.toBeInTheDocument();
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
  it('explains each item: status detail, last sample and alert rule; OID unsupported is never shown as no data', async () => {
    const base = deviceMetrics();
    const zero = { ...base.items[0], id: 'i4', key: 'drops', name: 'Descartes', unit: 'count', instances: [{ ...base.items[0].instances[0], value: 0 }] };
    const timeout = { ...base.items[1], id: 'i5', key: 'mem', name: 'Memória', status: 'NO_DATA' as const, lastPolledAt: '2026-12-12T10:00:00.000Z', instances: [{ instance: '', label: null, adminUp: null, value: null, lastOutcome: 'TIMEOUT' as const, lastObservedAt: '2026-12-12T10:00:00.000Z', lastOkAt: '2026-12-12T09:50:00.000Z', status: 'ERROR' as const }] };
    device(deviceMetrics({ items: [...base.items, zero, timeout] }));
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    const row = async (name: string) => (await screen.findByText(name, { selector: 'td strong' })).closest('tr')!;
    expect(await row('CPU')).toHaveTextContent(/Aviso · alerta aberto há/);
    expect(await row('CPU')).toHaveTextContent('Aviso > 90%');
    expect(await row('Descartes')).toHaveTextContent('OK · zero medido');
    expect(await row('Descartes')).toHaveTextContent('—');
    const fan = await row('Ventoinha');
    expect(fan).toHaveTextContent('OID não suportado');
    expect(fan).not.toHaveTextContent('Sem dados');
    expect(fan).toHaveTextContent('Nunca');
    expect(await row('Temperatura')).toHaveTextContent('Sem dados');
    const mem = await row('Memória');
    expect(mem).toHaveTextContent('Erro de recolha · Tempo esgotado');
    expect(mem).toHaveTextContent(/Último OK/);
    for (const header of ['Item', 'Última amostra', 'Regra de alerta']) expect(screen.getByRole('columnheader', { name: header })).toBeInTheDocument();
  });

  it('moves interval and enabled into an item Override form for operators', async () => {
    device(deviceMetrics());
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate />);
    const override = await screen.findByRole('button', { name: 'Ajustar CPU neste equipamento' });
    expect(screen.queryByRole('combobox', { name: /Intervalo/ })).not.toBeInTheDocument();
    fireEvent.click(override);
    const form = screen.getByRole('form', { name: 'Ajustar CPU neste equipamento' });
    fireEvent.change(within(form).getByRole('combobox'), { target: { value: '10' } });
    fireEvent.submit(form);
    await waitFor(() => expect(mockedFetch).toHaveBeenCalledWith('/api/v1/metrics/devices/d1/items/cpu', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ intervalMinutes: 10 }) })));
  });

  it('says which templates share an item, lists the rest in a keyboard-reachable tooltip, names the interval owner, and shows nothing when not shared', async () => {
    const base = deviceMetrics();
    const sharers = [{ templateId: 'tpl-b', templateName: 'Cisco CPU', key: 'cpu' }, { templateId: 'tpl-c', templateName: 'Core LX', key: 'cpu.load' }];
    device(deviceMetrics({ items: [{ ...base.items[0], sharedWith: [...sharers, { templateId: base.items[0].templateId!, templateName: 'own', key: 'cpu' }] }, { ...base.items[1], sharedWith: [] }] }));
    wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    const cpu = (await screen.findByText('CPU', { selector: 'td strong' })).closest('tr')!;
    expect(cpu).toHaveTextContent('Partilhado com Cisco CPU');
    expect(cpu).toHaveTextContent('intervalo definido por Switch base');
    const more = within(cpu).getByRole('button', { name: 'Partilhado com Cisco CPU, Core LX' });
    expect(more).toHaveTextContent('+1');
    expect(more.parentElement!.querySelector('.metrics-tip-text')!.textContent).toBe('Partilhado com Cisco CPU, Core LX');
    const temp = screen.getByText('Temperatura', { selector: 'td strong' }).closest('tr')!;
    expect(temp).not.toHaveTextContent(/Partilhado|definido por/);
    expect(cpu).not.toHaveTextContent('own');
  });

  it('shows a FAILED link in an error style with the translated error code', async () => {
    device(deviceMetrics({ links: [{ ...deviceMetrics().links[0], status: 'FAILED', lastErrorCode: 'METRIC_KEY_CONFLICT' }] }));
    const { container } = wrap(<DeviceMetricsPanel deviceId="d1" deviceName="core-sw-01" canOperate={false} />);
    await screen.findByText('Switch base', { selector: '.metrics-template-chip strong' });
    const chip = container.querySelector('.metrics-template-chip')!;
    expect(chip).toHaveClass('is-failed');
    expect(chip.querySelector('.metrics-link-error')!.textContent).not.toBe('');
    expect(chip.querySelector('.metrics-link-error')).toHaveTextContent('Conflito de chaves com outro modelo ligado');
    expect(chip.querySelector('.metrics-link-error')!.textContent).not.toMatch(/METRIC_KEY_CONFLICT|\{/);
  });
});

describe('History chart', () => {
  const chartHistory = { ...history, points: [
    { t: '2026-12-11T12:00:00.000Z', value: 52.65, outcome: 'OK' as const },
    { t: '2026-12-11T14:00:00.000Z', value: 94, outcome: 'OK' as const },
    { t: '2026-12-11T16:00:00.000Z', value: null, outcome: 'TIMEOUT' as const },
    { t: '2026-12-11T18:00:00.000Z', value: 40, outcome: 'OK' as const },
  ], gaps: [{ from: '2026-12-11T20:00:00.000Z', to: '2026-12-11T21:00:00.000Z' }] } as MetricHistory;

  it('rounds the value axis to 0/25/50/75/100', () => {
    expect(niceTicks(0, 94)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(0, 52.65)).toEqual([0, 20, 40, 60]);
    const { container } = wrap(<MetricHistoryChart history={chartHistory} />);
    const labels = [...container.querySelectorAll('svg text.metric-axis-label')].map((node) => node.textContent);
    expect(labels).toEqual(expect.arrayContaining(['0%', '25%', '50%', '75%', '100%']));
    expect(labels.some((label) => /105|52[,.]65/.test(label ?? ''))).toBe(false);
  });

  it('summarises peak, gaps and failed polls, and Show the numbers reveals every value in a table', () => {
    wrap(<MetricHistoryChart history={chartHistory} />);
    expect(screen.getByText(/Pico 94% às .* · sem dados .*–.* · 1 recolha falhada às/)).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Mostrar os números' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Ocultar os números' })).toHaveAttribute('aria-expanded', 'true');
    const table = within(screen.getByRole('region', { name: 'Amostras de CPU' })).getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(1 + 4 + 1);
    expect(table).toHaveTextContent(/52[,.]65%/);
    expect(table).toHaveTextContent('Tempo esgotado');
    expect(rows[5]).toHaveTextContent('Sem dados de');
  });

  it('keeps the numbers region in the DOM for aria-controls and lists threshold rule names next to the table', () => {
    const rule = deviceMetrics().rules[0];
    wrap(<MetricHistoryChart history={{ ...chartHistory, thresholds: [rule] }} />);
    const toggle = screen.getByRole('button', { name: 'Mostrar os números' });
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(region).not.toBeNull();
    expect(region).not.toBeVisible();
    fireEvent.click(toggle);
    expect(region).toBeVisible();
    expect(screen.getByLabelText('Limiares das regras')).toHaveTextContent(/CPU alto.*90/);
  });
});
