import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DashboardService, topbarAlertHref } from './dashboard.service';

function serviceWith(prisma: Record<string, unknown>, queue: Record<string, unknown> = {}, operations: Record<string, unknown> = { list: async () => ({ items: [] }) }) {
  const service = Object.create(DashboardService.prototype) as DashboardService;
  Object.assign(service as object, {
    prisma,
    discoveryQueue: queue,
    ipamAccess: { whereFor: async (_user: unknown, _action: unknown, resource: string) => ({ resource }) },
    infrastructureAccess: { visibleRoomIds: async () => [], visibleUnplacedSiteIds: async () => [] },
    operations,
    requiredConfig: { topbarAlerts: async () => [] },
  });
  return service;
}

test('global search ignores queries shorter than two characters', async () => {
  const service = serviceWith({});
  const result = await service.search(' a ', '8', { id: 'user', externalId: 'external', username: 'reader', roles: ['READ_ONLY'] });
  assert.deepEqual(result, { items: [] });
});

test('global search caps the limit and applies application roles', async () => {
  let applicationWhere: unknown;
  let applicationTake = 0;
  const empty = { findMany: async () => [] };
  const service = serviceWith({
    site: empty,
    device: empty,
    deviceInterface: empty,
    host: empty,
    service: empty,
    vlan: empty,
    subnet: empty,
    ipAddress: empty,
    applicationLink: {
      findMany: async (args: { where: unknown; take: number }) => {
        applicationWhere = args.where;
        applicationTake = args.take;
        return [{ id: 'app-1', name: 'Monitorização', category: 'Operações', url: 'https://monitor.example' }];
      },
    },
  });

  const result = await service.search('monitor', '200', { id: 'user', externalId: 'external', username: 'operator', roles: ['NETWORK_OPERATOR'] });
  assert.equal(applicationTake, 20);
  assert.match(JSON.stringify(applicationWhere), /NETWORK_OPERATOR/);
  assert.deepEqual(result.items[0], { id: 'app-1', type: 'APPLICATION', title: 'Monitorização', detail: 'Aplicação · Operações', href: 'https://monitor.example' });
});

test('global search includes scoped interfaces, hosts and services with deep links', async () => {
  const empty = { findMany: async () => [] };
  const service = serviceWith({
    site: empty,
    device: empty,
    vlan: empty,
    subnet: empty,
    ipAddress: empty,
    applicationLink: empty,
    deviceInterface: { findMany: async () => [{ id: 'if-1', name: 'Gi1/0/1', portKey: '1', macAddress: 'aa:bb', device: { id: 'dev-1', name: 'sw-core', siteId: 'site-1', site: { name: 'Core' } } }] },
    host: { findMany: async (args: { where: unknown }) => {
      assert.match(JSON.stringify(args.where), /host/);
      return [{ id: 'host-1', name: 'app-server', hostname: 'srv-1', observedHostname: null, macAddress: null, ipAddresses: [{ subnet: { siteId: 'site-1', site: { name: 'Core' } } }], device: null }];
    } },
    service: { findMany: async () => [{ id: 'service-1', name: 'HTTPS', protocol: 'TCP', port: 443, host: { id: 'host-1', name: 'app-server', ipAddresses: [{ subnet: { siteId: 'site-1' } }], device: null } }] },
  });

  const result = await service.search('srv', '20', { id: 'user', externalId: 'external', username: 'operator', roles: ['NETWORK_OPERATOR'] });
  assert.deepEqual(result.items.filter((item) => ['INTERFACE', 'HOST', 'SERVICE'].includes(item.type)), [
    { id: 'if-1', type: 'INTERFACE', title: 'Gi1/0/1', detail: 'Interface · sw-core · aa:bb', href: '/infraestrutura?siteId=site-1&tab=interfaces&deviceId=dev-1' },
    { id: 'host-1', type: 'HOST', title: 'app-server', detail: 'Host · srv-1', href: '/ipam?siteId=site-1&hostId=host-1' },
    { id: 'service-1', type: 'SERVICE', title: 'HTTPS', detail: 'Service · app-server · TCP/443', href: '/ipam?siteId=site-1&hostId=host-1' },
  ]);
});

test('topbar state degrades when Redis is unavailable and adapts persisted alerts', async () => {
  const now = new Date();
  const service = serviceWith({
    discoveryJob: {
      findMany: async () => [{ id: 'running-1', name: 'Discovery core', status: 'RUNNING', subnet: { cidr: '10.1.0.0/24' } }],
    },
    systemSettings: { findFirst: async () => ({ setupCompleted: true, setupCompletedAt: now }) },
    roleRequest: { count: async () => 0 }, notification: { findMany: async () => [], count: async () => 0 },
  }, { getJobCounts: async () => { throw new Error('Redis offline'); } }, { list: async () => ({ items: [{ id: 'alert-1', severity: 'WARNING', title: 'Discovery falhou', detail: 'Timeout', actionHref: '/descoberta', lastOccurredAt: now }] }) });

  const result = await service.topbarState({ id: 'user', externalId: 'external', username: 'admin', roles: ['ADMIN'] });
  assert.equal(result.environment.state, 'DEGRADED');
  assert.equal(result.environment.services.find((item) => item.key === 'redis')?.state, 'UNAVAILABLE');
  assert.ok(result.alerts.some((item) => item.id === 'alert-1'));
  assert.deepEqual(result.processes[0], { id: 'running-1', label: 'Discovery core', detail: '10.1.0.0/24', state: 'RUNNING', href: '/descoberta?jobId=running-1' });
});

test('topbar state appends the persistent missing-config alerts after the capped operational alerts', async () => {
  const now = new Date();
  const many = Array.from({ length: 10 }, (_, index) => ({ id: `alert-${index}`, severity: 'WARNING', title: 'x', detail: 'y', actionHref: '/', lastOccurredAt: now }));
  const service = serviceWith({
    discoveryJob: { findMany: async () => [] },
    systemSettings: { findFirst: async () => ({ setupCompleted: true, setupCompletedAt: now }) },
    roleRequest: { count: async () => 0 }, notification: { findMany: async () => [], count: async () => 0 },
  }, { getJobCounts: async () => ({}) }, { list: async () => ({ items: many }) });
  (service as any).requiredConfig = { topbarAlerts: async () => [{ id: 'device-missing-config-power', severity: 'WARNING', title: '3 dispositivos sem tomadas de energia configuradas', detail: 'd', href: '/infraestrutura?tab=devices&missingConfig=power', occurredAt: now.toISOString(), persistent: true, kind: 'DEVICE_MISSING_CONFIG', config: 'power', count: 3 }] };
  const result = await service.topbarState({ id: 'user', externalId: 'external', username: 'admin', roles: ['ADMIN'] });
  const last = result.alerts[result.alerts.length - 1] as any;
  assert.equal(last.id, 'device-missing-config-power');
  assert.equal(last.persistent, true);
  assert.equal(result.alerts.filter((item) => item.id === 'device-missing-config-power').length, 1);
});

test('topbar state stays up when the missing-config source fails, and the failure is logged', async () => {
  const now = new Date();
  const service = serviceWith({
    discoveryJob: { findMany: async () => [] },
    systemSettings: { findFirst: async () => ({ setupCompleted: true, setupCompletedAt: now }) },
    roleRequest: { count: async () => 0 }, notification: { findMany: async () => [], count: async () => 0 },
  }, { getJobCounts: async () => ({}) });
  (service as any).requiredConfig = { topbarAlerts: async () => { throw new Error('db down'); } };
  const { Logger } = await import('@nestjs/common');
  const original = Logger.prototype.warn; const warnings: string[] = [];
  Logger.prototype.warn = function (message: unknown) { warnings.push(String(message)); } as any;
  try {
    const result = await service.topbarState({ id: 'user', externalId: 'external', username: 'admin', roles: ['ADMIN'] });
    assert.deepEqual(result.alerts, []);
  } finally { Logger.prototype.warn = original; }
  assert.ok(warnings.some((message) => message.includes('db down')), warnings.join('|'));
});

test('topbar trap alerts open the device that sent them; other alerts keep their own link', () => {
  assert.equal(topbarAlertHref({ source: 'SNMP_TRAP', actionHref: '/snmp?tab=traps', relatedDeviceId: 'dev 1', siteId: 'site-1' }), '/infraestrutura/equipamentos/dev%201?siteId=site-1');
  assert.equal(topbarAlertHref({ source: 'SNMP_TRAP', actionHref: '/snmp?tab=traps', relatedDeviceId: null, siteId: 'site-1' }), '/snmp?tab=traps');
  assert.equal(topbarAlertHref({ source: 'SNMP_DRIFT', actionHref: '/snmp?drift=1', relatedDeviceId: 'dev', siteId: null }), '/snmp?drift=1');
  assert.equal(topbarAlertHref({ source: 'CAPACITY', actionHref: null, relatedDeviceId: 'dev', siteId: null }), '/infraestrutura/equipamentos/dev');
  assert.equal(topbarAlertHref({ source: 'SYSTEM_HEALTH', actionHref: null, relatedDeviceId: null, siteId: null }), '/');
});

test('topbar keeps HIGH as HIGH (not CRITICAL), orders it between CRITICAL and WARNING, and carries the per-user read flag', async () => {
  const now = new Date();
  const items = [
    { id: 'w', severity: 'WARNING', title: 'W', detail: '', actionHref: null, source: 'DISCOVERY', siteId: null, lastOccurredAt: now, readAt: null },
    { id: 'h', severity: 'HIGH', title: 'H', detail: '', actionHref: null, source: 'SNMP_POLL', siteId: null, lastOccurredAt: now, readAt: now },
    { id: 'c', severity: 'CRITICAL', title: 'C', detail: '', actionHref: null, source: 'SYSTEM_HEALTH', siteId: null, lastOccurredAt: now, readAt: null },
  ];
  const service = serviceWith({
    discoveryJob: { findMany: async () => [] },
    systemSettings: { findFirst: async () => ({ setupCompleted: true, setupCompletedAt: now }) },
    roleRequest: { count: async () => 0 }, notification: { findMany: async () => [], count: async () => 0 },
  }, { getJobCounts: async () => ({}) }, { list: async () => ({ items }) });
  const result = await service.topbarState({ id: 'user', externalId: 'external', username: 'admin', roles: ['ADMIN'] });
  assert.deepEqual(result.alerts.map((alert) => [alert.id, alert.severity, alert.read]), [['c', 'CRITICAL', false], ['h', 'HIGH', true], ['w', 'WARNING', false]]);
});
