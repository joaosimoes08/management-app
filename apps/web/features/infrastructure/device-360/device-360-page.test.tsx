import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch, setApiTokenProvider } from '@/lib/api/client';
import { entityHref } from '@/lib/routes';
import { clearAssetBlobCache } from '../components/asset-image';
import { Device360Page, driftCounts, snmpDriftStatusLabel, snmpStateLabel } from './device-360-page';

vi.mock('@/components/layout/app-shell', () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
const roles = vi.hoisted(() => ({ current: ['ADMIN'] as string[] }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ hasRole: (role: string) => roles.current.includes(role), user: { id: 'u1' }, authenticated: true }) }));
// Only apiFetch is replaced: asset images go through the real apiBlob, with the token from the registered provider.
vi.mock('@/lib/api/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api/client')>()), apiFetch: vi.fn() }));
vi.mock('@/lib/runtime-config', () => ({ getPublicRuntimeConfig: () => ({ apiUrl: '' }) }));

const device = { id: 'd1', name: 'core-sw-01', type: 'SWITCH', status: 'ACTIVE', siteId: 's1', isCritical: false, rack: null, model: null };

const limits = { cpuPercent: 90, cpuSustainMinutes: 5, memoryPercent: 90, temperatureHighCelsius: null, temperatureCriticalCelsius: null, interfaceErrorsPerMinute: 10 };
const thresholds = { deviceId: 'd1', siteId: 's1', defaults: limits, site: null, device: null, effective: limits, sources: Object.fromEntries(Object.keys(limits).map((key) => [key, 'DEFAULT'])) };

function routeApi(overrides: Record<string, unknown> = {}, deviceBody: Record<string, unknown> = device) {
  vi.mocked(apiFetch).mockImplementation(async (url: string) => {
    // SNMP P2-9 history and limits answer before the broad '/api/v1/snmp/devices/' overrides some tests use.
    if (url.includes('/health/history')) return { deviceId: 'd1', from: '2026-11-23T10:00:00.000Z', to: '2026-11-24T10:00:00.000Z', retentionDays: 30, items: [] };
    if (url.endsWith('/health-thresholds')) return thresholds;
    for (const [prefix, body] of Object.entries(overrides)) if (url.startsWith(prefix)) return body;
    if (url === '/api/v1/devices/d1') return deviceBody;
    if (url.startsWith('/api/v1/interfaces')) return [];
    if (url.startsWith('/api/v1/snmp/devices/')) return { config: null, drifts: [], traps: [] };
    return { items: [] };
  });
}

const renderPage = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Device360Page deviceId="d1" /></QueryClientProvider>);
const section = (name: string) => screen.getByRole('region', { name });

beforeEach(() => { roles.current = ['ADMIN']; vi.mocked(apiFetch).mockReset(); });
afterEach(cleanup);

describe('Device360Page', () => {
  it('names missing required configs by their registry label, not the raw key', async () => {
    const registry = { tabs: [], configs: [{ key: 'rearImage', kind: 'FEATURE', tab: 'imagens', fields: [], label: 'Imagem traseira', missingMessage: '' }, { key: 'power', kind: 'FEATURE', tab: 'energia', fields: [], label: 'Tomadas de energia', missingMessage: '' }] };
    routeApi({ '/api/v1/devices/required-configs': registry }, { ...device, requiredConfig: { missing: ['rearImage', 'power', 'futureKey'], missingTabs: [], complete: false } });
    renderPage();
    expect(await screen.findByText('Configuração em falta: Imagem traseira, Tomadas de energia, futureKey')).toBeInTheDocument();
  });

  it('loads the device photo with the Bearer token and shows it from a blob URL, never the API URL directly', async () => {
    clearAssetBlobCache();
    setApiTokenProvider(async () => 'test-token');
    const fetchMock = vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchMock);
    const createObjectURL = vi.fn(() => 'blob:http://localhost:3000/photo-1');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    try {
      routeApi({}, { ...device, frontAsset: { id: 'asset-1', filename: 'front.png', mimeType: 'image/png' } });
      renderPage();
      const image = await screen.findByRole('img', { name: 'Frente de core-sw-01' });
      expect(image).toHaveAttribute('src', 'blob:http://localhost:3000/photo-1');
      expect(image).toHaveClass('device-360-image');
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/assets/asset-1/file', expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }));
      // A plain <img src> to the API cannot send the token and is blocked by the API's Cross-Origin-Resource-Policy.
      expect(document.querySelector('img[src*="/api/v1/assets/"]')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      setApiTokenProvider(null);
      clearAssetBlobCache();
    }
  });

  it('shows no device photo and requests none when neither the device nor its model has one', async () => {
    clearAssetBlobCache();
    setApiTokenProvider(async () => 'test-token');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      routeApi();
      renderPage();
      await screen.findByRole('heading', { level: 1, name: 'core-sw-01' });
      expect(document.querySelector('.device-360-image')).toBeNull();
      expect(screen.queryByText('Imagem indisponível')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('remembers the device page in recently viewed items', async () => {
    window.localStorage.clear();
    routeApi();
    renderPage();
    await screen.findByRole('heading', { level: 1, name: 'core-sw-01' });
    const recent = JSON.parse(window.localStorage.getItem('management-app:recent-items:u1') ?? '[]');
    expect(recent[0]).toMatchObject({ id: 'device:d1', kind: 'Equipamento', label: 'core-sw-01', href: '/infraestrutura/equipamentos/d1?siteId=s1' });
  });

  it('shows an explicit empty state in every section, never a blank', async () => {
    routeApi();
    renderPage();
    expect(await screen.findByRole('heading', { level: 1, name: 'core-sw-01' })).toBeInTheDocument();
    expect(await within(section('Interfaces e IPs')).findByText('Sem interfaces registadas.')).toBeInTheDocument();
    expect(await within(section('Interfaces e IPs')).findByText('Sem IPs atribuídos.')).toBeInTheDocument();
    expect(await within(section('Ligações')).findByText('Sem ligações registadas.')).toBeInTheDocument();
    expect(within(section('Energia')).getByText('Sem tomadas de PDU ligadas.')).toBeInTheDocument();
    expect(await within(section('SNMP')).findByText('Sem SNMP configurado.')).toBeInTheDocument();
    expect(await within(section('Host e serviços')).findByText('Sem host associado.')).toBeInTheDocument();
    expect(await within(section('Ciclo de vida')).findByText('Sem datas de ciclo de vida.')).toBeInTheDocument();
    expect(within(section('Atestação')).getByText('Não é um ativo crítico.')).toBeInTheDocument();
    expect(await within(section('Alterações')).findByText('Sem alterações abertas ou agendadas.')).toBeInTheDocument();
    expect(await within(section('Histórico')).findByText('Sem eventos de auditoria.')).toBeInTheDocument();
    expect(screen.queryByTestId('tier-badge')).not.toBeInTheDocument();
  });

  it('asks the API for this device\'s lifecycle dates by deviceId, without an over-wide date range', async () => {
    routeApi({ '/api/v1/lifecycle-dates': { items: [{ id: 'l1', deviceId: 'd1', kind: 'WARRANTY', dueDate: '2045-06-30' }] } });
    renderPage();
    expect(await within(await screen.findByRole('region', { name: 'Ciclo de vida' })).findByText(/WARRANTY/)).toBeInTheDocument();
    const urls = vi.mocked(apiFetch).mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/v1/lifecycle-dates'));
    expect(urls).toEqual(['/api/v1/lifecycle-dates?siteId=s1&deviceId=d1']);
  });

  it('offers a retry when a section fails to load, and recovers', async () => {
    let fail = true;
    routeApi();
    const base = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/v1/lifecycle-dates')) { if (fail) throw new Error('400'); return { items: [{ id: 'l1', deviceId: 'd1', kind: 'SUPPORT', dueDate: '2030-01-01' }] }; }
      return base(url, init);
    });
    renderPage();
    const card = await screen.findByRole('region', { name: 'Ciclo de vida' });
    expect(await within(card).findByText('Não foi possível carregar esta secção.')).toBeInTheDocument();
    fail = false;
    fireEvent.click(within(card).getByRole('button', { name: 'Tentar novamente' }));
    expect(await within(card).findByText(/SUPPORT/)).toBeInTheDocument();
    expect(within(card).queryByText('Não foi possível carregar esta secção.')).not.toBeInTheDocument();
  });

  it('links every section to its full page filtered to this device', async () => {
    routeApi();
    renderPage();
    await screen.findByRole('heading', { level: 1, name: 'core-sw-01' });
    expect(within(section('Interfaces e IPs')).getByRole('link', { name: /Ver no IPAM/ })).toHaveAttribute('href', '/ipam?siteId=s1&q=core-sw-01');
    expect(within(section('Ligações')).getByRole('link', { name: /Topologia/ })).toHaveAttribute('href', '/topology?siteId=s1&deviceId=d1');
    expect(within(section('SNMP')).getByRole('link', { name: /SNMP/ })).toHaveAttribute('href', '/snmp?deviceId=d1');
    expect(within(section('Histórico')).getByRole('link', { name: /Auditoria/ })).toHaveAttribute('href', '/auditoria?entityType=Device&entityId=d1&q=d1');
    expect(within(section('Host e serviços')).getByRole('link', { name: /servidores/i })).toHaveAttribute('href', '/infraestrutura?tab=devices&type=SERVER&hosts-site=s1');
  });

  it('"Impacto" shows what goes down for this device and links the path view (Step 34)', async () => {
    routeApi({ '/api/v1/topology/impact': { origin: { kind: 'DEVICE', id: 'd1', name: 'core-sw-01' }, siteId: 's1', maxDepth: 12, includeLogical: false, truncated: true, anchorMode: 'explicit', anchorDeviceIds: ['fw'], down: [], affected: [], powerDegraded: [], hosts: [], applications: [], critical: { T1: [], T2: [], T3: [], untiered: [] }, counts: { down: 0, affected: 0, powerDegraded: 0, hosts: 0, services: 0, applications: 0, tier1: 0 }, hiddenCount: 0, elapsedMs: 1 } });
    renderPage();
    await screen.findByRole('heading', { level: 1, name: 'core-sw-01' });
    expect(screen.getByRole('link', { name: /Caminho até/ })).toHaveAttribute('href', '/topology?siteId=s1&pathFrom=d1');
    const button = screen.getByRole('button', { name: 'Impacto' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByTestId('impact-truncated')).toBeInTheDocument();
    expect(vi.mocked(apiFetch).mock.calls.map(([url]) => String(url))).toContain('/api/v1/topology/impact?deviceId=d1');
  });

  it('"Editar" opens today\'s edit form unchanged', async () => {
    routeApi();
    renderPage();
    expect(await screen.findByRole('link', { name: 'Editar' })).toHaveAttribute('href', '/infraestrutura?siteId=s1&tab=devices&deviceId=d1&focus=device');
  });

  it('hides sections and actions the role cannot access, without calling their endpoints', async () => {
    roles.current = ['READ_ONLY'];
    routeApi();
    renderPage();
    await screen.findByRole('heading', { level: 1, name: 'core-sw-01' });
    expect(screen.queryByRole('region', { name: 'Histórico' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Atestação' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Editar' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Criar alteração/ })).not.toBeInTheDocument();
    expect(section('SNMP')).toBeInTheDocument();
    const urls = vi.mocked(apiFetch).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.startsWith('/api/v1/audit'))).toBe(false);
    expect(urls.some((url) => url.startsWith('/api/v1/interfaces'))).toBe(false);
    expect(urls.some((url) => url.startsWith('/api/v1/critical-assets'))).toBe(false);
  });

  it('renders related data, the tier badge, and the linked Linux host with its services', async () => {
    routeApi({
      '/api/v1/topology/connections': { items: [{ id: 'c1', type: 'PHYSICAL', sourceDeviceId: 'd1', targetDeviceId: 'd2', sourceDevice: device, targetDevice: { id: 'd2', name: 'fw-01' }, sourceInterface: { name: 'Gi1/0/1' } }, { id: 'c2', sourceDeviceId: 'x', targetDeviceId: 'y' }] },
      '/api/v1/change-plans': { items: [{ id: 'p1', title: 'Troca do core', status: 'APPROVED', plannedStartAt: '2026-12-01T10:00:00Z', items: [{ entityType: 'DEVICE', entityId: 'd1' }] }, { id: 'p2', title: 'Fechada', status: 'COMPLETED', plannedStartAt: '2026-10-01T10:00:00Z', items: [{ entityType: 'DEVICE', entityId: 'd1' }] }] },
      '/api/v1/linux-agents/hosts/h1/services': [{ id: 'sv1', name: 'ssh', protocol: 'tcp', port: 22, observedStatus: 'RUNNING' }],
      '/api/v1/linux-agents/hosts': { staleMinutes: 15, items: [{ id: 'h1', name: 'core-host', operatingSystem: 'Debian 12', device: { id: 'd1', name: 'core-sw-01', siteId: 's1' }, agent: { state: 'ONLINE' } }, { id: 'h2', name: 'other-host', device: { id: 'd9' } }] },
    }, { ...device, isCritical: true, criticalityTier: 'T1' });
    renderPage();
    expect(await screen.findByTestId('tier-badge')).toHaveTextContent('T1 · Vital');
    const link = await within(section('Ligações')).findByRole('link', { name: 'fw-01' });
    expect(link).toHaveAttribute('href', '/infraestrutura/equipamentos/d2?siteId=s1');
    expect(within(section('Ligações')).getAllByRole('listitem')).toHaveLength(1);
    expect(await within(section('Alterações')).findByText('Troca do core')).toBeInTheDocument();
    expect(within(section('Alterações')).queryByText('Fechada')).not.toBeInTheDocument();
    const host = section('Host e serviços');
    expect(await within(host).findByText('core-host')).toBeInTheDocument();
    expect(within(host).getByText('ssh:22 (tcp) · RUNNING')).toBeInTheDocument();
    expect(within(host).queryByText('other-host')).not.toBeInTheDocument();
    expect(vi.mocked(apiFetch).mock.calls.map(([url]) => String(url))).toContain('/api/v1/linux-agents/hosts?siteId=s1');
  });

  it('shows "Crítico" for a critical device without a tier, and no host section for roles without host access', async () => {
    roles.current = ['STORAGE_OPERATOR'];
    routeApi({}, { ...device, isCritical: true });
    renderPage();
    expect(await screen.findByTestId('tier-badge')).toHaveTextContent('Crítico');
    expect(screen.queryByRole('region', { name: 'Host e serviços' })).not.toBeInTheDocument();
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).startsWith('/api/v1/linux-agents'))).toBe(false);
  });

  it('never lists hosts across all Sites when the device has no Site', async () => {
    routeApi({}, { ...device, siteId: null });
    renderPage();
    expect(await within(await screen.findByRole('region', { name: 'Host e serviços' })).findByText('Sem host associado.')).toBeInTheDocument();
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).startsWith('/api/v1/linux-agents'))).toBe(false);
  });

  it('shows a clear message instead of a blank page when the device cannot load', async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error('404'));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Equipamento não encontrado');
  });

  it('EntityLink for a device points to the Device 360 page', () => {
    expect(entityHref({ kind: 'device', id: 'd1', siteId: 's1' })).toBe('/infraestrutura/equipamentos/d1?siteId=s1');
  });

  it('counts PENDING drifts from the SNMP overview (SNMP Phase 1 step 5.4)', async () => {
    routeApi({ '/api/v1/snmp/devices/': { config: { enabled: true }, latestSnapshot: { observedAt: '2026-11-23T10:00:00.000Z' }, drifts: [{ id: 'x1', status: 'PENDING' }, { id: 'x2', status: 'PENDING' }, { id: 'x3' }], traps: [{ id: 't1' }] } });
    renderPage();
    const snmp = await screen.findByRole('region', { name: 'SNMP' });
    const label = await within(snmp).findByText('Divergências pendentes');
    expect(label.nextElementSibling).toHaveTextContent('3');
    expect(within(snmp).queryByText('Drifts abertos')).not.toBeInTheDocument();
  });

  it('shows "Estado desconhecido" when the SNMP config has no enabled state, instead of "Ativo"', async () => {
    routeApi({ '/api/v1/snmp/devices/': { config: { id: 'c1' }, drifts: [], traps: [] } });
    renderPage();
    const snmp = await screen.findByRole('region', { name: 'SNMP' });
    const label = await within(snmp).findByText('Estado');
    expect(label.nextElementSibling).toHaveTextContent('Estado desconhecido');
    expect(within(snmp).queryByText('Ativo')).not.toBeInTheDocument();
  });

  it('maps the SNMP enabled flag to Ativo, Desativado or Estado desconhecido', () => {
    expect(snmpStateLabel(true)).toBe('Ativo');
    expect(snmpStateLabel(false)).toBe('Desativado');
    expect(snmpStateLabel(undefined)).toBe('Estado desconhecido');
    expect(snmpStateLabel(null)).toBe('Estado desconhecido');
  });

  it('labels drift statuses in Portuguese and counts other statuses apart', () => {
    expect(snmpDriftStatusLabel('PENDING')).toBe('Pendente');
    expect(snmpDriftStatusLabel('ACCEPTED')).toBe('Aceite');
    expect(snmpDriftStatusLabel('IGNORED')).toBe('Ignorada');
    expect(snmpDriftStatusLabel(undefined)).toBe('Pendente');
    expect(snmpDriftStatusLabel('NEW_STATUS')).toBe('NEW_STATUS');
    expect(driftCounts([{ status: 'PENDING' }, {}, { status: 'ACCEPTED' }])).toEqual({ pending: 2, other: [['ACCEPTED', 1]] });
  });

  it.each(['#', '', 'undefined', '%23', 'd1/retire'])('does not request GET /api/v1/devices/<id> for the placeholder id %j and shows the not-found state', async (placeholder) => {
    routeApi();
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Device360Page deviceId={placeholder} /></QueryClientProvider>);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(vi.mocked(apiFetch).mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/v1/devices'))).toEqual([]);
  });
});
