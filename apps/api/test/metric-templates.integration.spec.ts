import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { PrismaClient } from '@simoes/database';
import { AccessPolicyService } from '../src/access/access-policy.service';
import { InfrastructureAccessService } from '../src/infrastructure/infrastructure-access.service';
import { collectMetricAlerts, METRIC_ALERT_SOURCE } from '../src/metrics/metric-evaluation';
import { MetricTemplatesService, seedBuiltInTemplates } from '../src/metrics/metric-templates.service';
import { OperationsService } from '../src/operations/operations.service';

// Metrics templates MVP: built-in seeding, link/unlink, versioning, preview + propagation with overrides, the device
// view and history, and rule evaluation through the existing OperationalAlert pipeline (open, dedupe, auto-resolve).
const databaseUrl = process.env.DATABASE_URL ?? '';
if (!/[_-]test(?:\?|$)/i.test(databaseUrl)) throw new Error('Integration tests require an isolated DATABASE_URL whose database name ends in _test.');

const prisma = new PrismaClient();
const audit: Array<{ action: string; entityId?: string; metadata?: unknown }> = [];
const auditStub = { record: async (entry: { action: string; entityId?: string; metadata?: unknown }) => { audit.push(entry); return entry; }, recordMany: async (entries: Array<{ action: string }>) => { audit.push(...entries); } };
const access = new InfrastructureAccessService(prisma, auditStub as never, new AccessPolicyService());
const service = new MetricTemplatesService(prisma, auditStub as never, access);
const operations = new OperationsService(prisma, {} as never, {} as never, auditStub as never);
const admin = { id: 'b7000000-0000-4000-8000-0000000000aa', externalId: 'metrics-admin', username: 'metrics-admin', roles: ['ADMIN'] } as never;

const siteId = 'b7000000-0000-4000-8000-000000000001';
const deviceA = 'b7000000-0000-4000-8000-000000000002';
const deviceB = 'b7000000-0000-4000-8000-000000000003';
const noSnmp = 'b7000000-0000-4000-8000-000000000004';
const devices = [deviceA, deviceB, noSnmp];
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function cleanup() {
  await prisma.operationalAlert.deleteMany({ where: { source: METRIC_ALERT_SOURCE, entityId: { in: devices } } });
  await prisma.metricTemplateLink.deleteMany({ where: { deviceId: { in: devices } } });
  await prisma.metricItem.deleteMany({ where: { deviceId: { in: devices } } });
  await prisma.metricTemplate.deleteMany({ where: { builtInKey: null, name: { startsWith: 'IT metrics ' } } });
  await prisma.device.deleteMany({ where: { id: { in: devices } } });
  await prisma.site.deleteMany({ where: { id: siteId } });
}

before(async () => {
  await cleanup();
  await prisma.site.create({ data: { id: siteId, name: 'IT Metrics', code: 'IT-METRICS' } });
  await prisma.device.createMany({ data: [
    { id: deviceA, name: 'metrics-core', type: 'SWITCH', siteId },
    { id: deviceB, name: 'metrics-edge', type: 'SWITCH', siteId },
    { id: noSnmp, name: 'metrics-unmanaged', type: 'SWITCH', siteId },
  ] });
  await prisma.snmpDeviceConfig.createMany({ data: [{ deviceId: deviceA, enabled: true, intervalMinutes: 5 }, { deviceId: deviceB, enabled: true, intervalMinutes: 5 }] });
});
after(async () => { await cleanup(); await prisma.$disconnect(); });

const builtIn = async (key: string) => (await prisma.metricTemplate.findUnique({ where: { builtInKey: key } }))!;
let cloneId = '';

test('built-ins are seeded once and re-seeding an unchanged definition adds no version', async () => {
  await seedBuiltInTemplates(prisma);
  const second = await seedBuiltInTemplates(prisma);
  assert.deepEqual(second.map((entry) => entry.action), ['UNCHANGED', 'UNCHANGED', 'UNCHANGED']);
  const list = await service.list(admin);
  for (const key of ['generic-snmp-device', 'linux-host-snmp', 'switch-interfaces-snmp']) assert.ok(list.some((entry) => entry.builtInKey === key && entry.builtIn), key);
});

test('linking is idempotent, refuses devices without SNMP, and materialises items and rules by stable key', async () => {
  const generic = await builtIn('generic-snmp-device');
  const sw = await builtIn('switch-interfaces-snmp');
  const first = await service.link(admin, generic.id, [deviceA, noSnmp]);
  assert.deepEqual(first.results.map((row) => [row.deviceId, row.status, row.code ?? null]), [[deviceA, 'LINKED', null], [noSnmp, 'FAILED', 'METRIC_DEVICE_NOT_SNMP']]);
  assert.equal((await service.link(admin, generic.id, [deviceA])).results[0].status, 'ALREADY_LINKED');
  assert.equal((await service.link(admin, sw.id, [deviceA])).results[0].status, 'LINKED', 'Generic and Switch interfaces coexist on one device');
  const items = await prisma.metricItem.findMany({ where: { deviceId: deviceA, archivedAt: null } });
  // Link-time dedupe: Switch's traffic counters read the same OIDs as Generic's, so they are polled once (by Generic).
  assert.deepEqual(items.map((item) => item.key).sort(), ['if.in_octets', 'if.out_octets', 'sw.if.in_errors', 'sw.if.oper_status', 'sys.uptime']);
  assert.equal(new Set(items.map((item) => item.oid)).size, items.length, 'one item per OID');
  const rules = await prisma.metricAlertRule.findMany({ where: { deviceId: deviceA, archivedAt: null } });
  assert.deepEqual(rules.map((rule) => rule.key).sort(), ['sw.if.in_errors_high', 'sw.if.link_down', 'sys.no_data']);
  assert.ok(audit.some((entry) => entry.action === 'METRIC_TEMPLATE_LINKED' && entry.entityId === deviceA));
});

test('built-ins are read-only; a clone is editable and versioned with optimistic locking', async () => {
  const sw = await builtIn('switch-interfaces-snmp');
  await assert.rejects(() => service.update(admin, sw.id, { expectedVersion: sw.currentVersion, name: 'x' }), (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_BUILT_IN_READ_ONLY');
  await assert.rejects(() => service.remove(admin, sw.id), (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_BUILT_IN_READ_ONLY');
  const clone = await service.clone(admin, sw.id, { name: 'IT metrics switch copy' });
  cloneId = clone.id;
  assert.equal(clone.builtIn, false);
  assert.equal(clone.currentVersion, 1);
  await assert.rejects(() => service.create(admin, { name: 'IT metrics bad', definition: { items: [{ key: 'x.y', name: 'X', oid: 'nope', valueType: 'GAUGE', unit: '', intervalMinutes: 5 }], rules: [] } }),
    (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_INVALID' && error.getResponse().details.fields.some((field: any) => field.path === 'items[0].oid' && field.code === 'OID_INVALID'));
});

test('two description-only saves from the same loaded state: the second answers 409 (revision changes on every save)', async () => {
  const created = await service.create(admin, { name: 'IT metrics revision race', description: 'original', definition: { items: [{ key: 'rev.uptime', name: 'Uptime', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', unit: 's', intervalMinutes: 5 }], rules: [] } });
  // Two tabs load the same state.
  const [tabA, tabB] = await Promise.all([service.get(admin, created.id), service.get(admin, created.id)]);
  assert.equal(tabA.revision, tabB.revision);
  const savedA = await service.update(admin, created.id, { expectedVersion: tabA.currentVersion, expectedRevision: tabA.revision, description: 'saved in tab A' });
  assert.equal(savedA.currentVersion, tabA.currentVersion, 'a description-only save makes no new version');
  assert.equal(savedA.revision, tabA.revision + 1, 'but it bumps the revision');
  await assert.rejects(() => service.update(admin, created.id, { expectedVersion: tabB.currentVersion, expectedRevision: tabB.revision, description: 'saved in tab B' }),
    (error: any) => error.getStatus() === 409 && error.getResponse().code === 'METRIC_TEMPLATE_VERSION_CONFLICT' && error.getResponse().details.revision === savedA.revision);
  assert.equal((await service.get(admin, created.id)).description, 'saved in tab A', 'tab B did not overwrite tab A');
  // Clients that only send expectedVersion keep working.
  const legacy = await service.update(admin, created.id, { expectedVersion: savedA.currentVersion, name: 'IT metrics revision race 2' });
  assert.equal(legacy.revision, savedA.revision + 1);
});

test('a clone that reuses the keys of a linked template is refused on that device (key conflict)', async () => {
  const result = await service.link(admin, cloneId, [deviceA, deviceB]);
  assert.deepEqual(result.results.map((row) => [row.deviceId, row.status, row.code ?? null]), [[deviceA, 'FAILED', 'METRIC_KEY_CONFLICT'], [deviceB, 'LINKED', null]]);
  assert.equal(await prisma.metricTemplateLink.count({ where: { templateId: cloneId, deviceId: deviceA } }), 0, 'a failed link leaves nothing behind');
});

test('preview shows the per-device diff and propagation keeps device overrides', async () => {
  // Device override: errors threshold 5 instead of 1 (and a recovery that still does not overlap).
  await service.updateOverride(admin, deviceB, 'rules', 'sw.if.in_errors_high', { threshold: 5 });
  let rule = await prisma.metricAlertRule.findUnique({ where: { deviceId_key: { deviceId: deviceB, key: 'sw.if.in_errors_high' } } });
  assert.equal(rule!.threshold, 5);
  assert.ok(audit.some((entry) => entry.action === 'METRIC_OVERRIDE_UPDATED' && entry.entityId === deviceB));
  const outBefore = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceB, key: 'sw.if.out_octets' } } });

  const current = await service.get(admin, cloneId);
  const definition = structuredClone(current.definition) as any;
  const errorsRule = definition.rules.find((entry: any) => entry.key === 'sw.if.in_errors_high');
  errorsRule.threshold = 2; errorsRule.severity = 'HIGH';
  definition.items = definition.items.filter((item: any) => item.key !== 'sw.if.out_octets');
  const saved = await service.update(admin, cloneId, { expectedVersion: 1, definition, changeNote: 'stricter errors' });
  assert.equal(saved.currentVersion, 2);
  await assert.rejects(() => service.update(admin, cloneId, { expectedVersion: 1, name: 'IT metrics stale' }), (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_VERSION_CONFLICT');

  const preview = await service.preview(admin, cloneId);
  const device = preview.devices.find((entry) => entry.deviceId === deviceB)!;
  assert.equal(device.status, 'CHANGES');
  assert.equal(device.fromVersion, 1);
  assert.deepEqual(device.changes.map((change) => `${change.kind}:${change.key}:${change.change}:${change.fields.map((field) => field.field).join('|')}`).sort(), ['ITEM:sw.if.out_octets:REMOVED:', 'RULE:sw.if.in_errors_high:CHANGED:severity']);
  assert.deepEqual(device.preservedOverrides, [{ path: 'rules.sw.if.in_errors_high.threshold', deviceValue: 5, templateFrom: 1, templateTo: 2 }]);

  await assert.rejects(() => service.propagate(admin, cloneId, { expectedVersion: 1 }), (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_VERSION_CONFLICT');
  const propagated = await service.propagate(admin, cloneId, { expectedVersion: 2 });
  assert.deepEqual(propagated.results.map((row) => [row.deviceId, row.status]), [[deviceB, 'APPLIED']]);
  rule = await prisma.metricAlertRule.findUnique({ where: { deviceId_key: { deviceId: deviceB, key: 'sw.if.in_errors_high' } } });
  assert.equal(rule!.threshold, 5, 'override preserved');
  assert.equal(rule!.severity, 'HIGH', 'template change applied');
  const outAfter = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceB, key: 'sw.if.out_octets' } } });
  assert.equal(outAfter!.id, outBefore!.id);
  assert.ok(outAfter!.archivedAt, 'removed item is archived, not deleted');
  assert.equal((await prisma.metricTemplateLink.findUnique({ where: { templateId_deviceId: { templateId: cloneId, deviceId: deviceB } } }))!.appliedVersion, 2);
  assert.equal((await service.propagate(admin, cloneId, { expectedVersion: 2 })).results[0].status, 'UNCHANGED', 'propagating again is a no-op');
  await assert.rejects(() => service.remove(admin, cloneId), (error: any) => error.getResponse().code === 'METRIC_TEMPLATE_IN_USE');
});

test('rules feed the existing alert pipeline: no-data and threshold alerts open once, dedupe, and auto-resolve', async () => {
  const pass = async () => { const plan = await collectMetricAlerts(prisma); await operations.reconcileSource(METRIC_ALERT_SOURCE, plan.candidates, undefined, true, [], plan.stillActiveKeys); return plan; };
  const open = async () => prisma.operationalAlert.findMany({ where: { source: METRIC_ALERT_SOURCE, entityId: deviceA, status: { not: 'RESOLVED' } } });
  // Device A: sys.uptime has never answered and was created 45 min ago → the 30-min no-data rule fires.
  const uptime = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceA, key: 'sys.uptime' } } });
  await prisma.metricItem.update({ where: { id: uptime!.id }, data: { createdAt: minutesAgo(45) } });
  // Interface 1: 10 errors/s over the last 10 minutes on the in-errors item (rule: avg 15 min > 1).
  const errorsItem = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceA, key: 'sw.if.in_errors' } } });
  await prisma.metricItem.update({ where: { id: errorsItem!.id }, data: { lastPolledAt: minutesAgo(0) } });
  await prisma.metricItemInstance.create({ data: { itemId: errorsItem!.id, instance: '1', label: 'Gi1/0/1', adminUp: true, lastObservedAt: minutesAgo(0), lastOutcome: 'OK', lastValue: 10, lastOkAt: minutesAgo(0) } });
  await prisma.metricSample.createMany({ data: [8, 5, 1].map((ago) => ({ itemId: errorsItem!.id, instance: '1', observedAt: minutesAgo(ago), value: 10, outcome: 'OK' as const })) });

  await pass();
  let alerts = await open();
  const rules = await prisma.metricAlertRule.findMany({ where: { deviceId: deviceA } });
  const noDataRule = rules.find((rule) => rule.key === 'sys.no_data')!;
  const errorsRule = rules.find((rule) => rule.key === 'sw.if.in_errors_high')!;
  assert.deepEqual(alerts.map((alert) => alert.dedupKey).sort(), [`metric:rule:${errorsRule.id}:1`, `metric:rule:${noDataRule.id}`].sort());
  const noData = alerts.find((alert) => alert.dedupKey === `metric:rule:${noDataRule.id}`)!;
  assert.equal(noData.title, 'Sem dados: No SNMP data for 30 minutes');
  assert.equal(noData.severity, 'WARNING');
  assert.equal(noData.actionHref, `/snmp?deviceId=${deviceA}&tab=metrics`);
  const ifAlert = alerts.find((alert) => alert.dedupKey.endsWith(':1'))!;
  assert.equal(ifAlert.title, 'Inbound errors above 1/s for 15 min (Gi1/0/1)');

  await pass();
  alerts = await open();
  assert.equal(alerts.length, 2, 'a second pass dedupes into the same alerts');
  assert.equal(await prisma.operationalAlert.count({ where: { source: METRIC_ALERT_SOURCE, entityId: deviceA } }), 2);

  const view = await service.device(admin, deviceA);
  const viewRule = view.rules.find((rule) => rule.key === 'sw.if.in_errors_high')!;
  assert.equal(viewRule.states[0].state, 'PROBLEM');
  assert.equal(viewRule.states[0].alert?.dedupKey, ifAlert.dedupKey);

  // Recovery: uptime answers again; errors drop to 0 (below the 0.1 recovery threshold).
  await prisma.metricItemInstance.create({ data: { itemId: uptime!.id, instance: '', lastObservedAt: minutesAgo(0), lastOutcome: 'OK', lastValue: 1000, lastOkAt: minutesAgo(0) } });
  await prisma.metricSample.deleteMany({ where: { itemId: errorsItem!.id } });
  await prisma.metricSample.create({ data: { itemId: errorsItem!.id, instance: '1', observedAt: minutesAgo(0), value: 0, outcome: 'OK' } });
  await pass();
  assert.equal((await open()).length, 0);
  const resolved = await prisma.operationalAlert.findMany({ where: { source: METRIC_ALERT_SOURCE, entityId: deviceA } });
  assert.ok(resolved.every((alert) => alert.status === 'RESOLVED' && alert.resolutionKind === 'AUTO'));
});

test('history returns raw points with gaps and the item\'s rule thresholds; trends for longer ranges', async () => {
  const errorsItem = (await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceA, key: 'sw.if.in_errors' } } }))!;
  await prisma.metricSample.createMany({ data: [60, 55, 30].map((ago) => ({ itemId: errorsItem.id, instance: '1', observedAt: minutesAgo(ago), value: ago, outcome: 'OK' as const })) });
  await assert.rejects(() => service.history(admin, deviceA, errorsItem.id, {}), (error: any) => error.getResponse().code === 'METRIC_INSTANCE_REQUIRED');
  const raw = await service.history(admin, deviceA, errorsItem.id, { instance: '1', from: minutesAgo(120).toISOString() });
  assert.equal(raw.resolution, 'RAW');
  assert.deepEqual(raw.points.map((point) => point.value), [60, 55, 30, 0]);
  assert.equal(raw.gaps.length, 2, '55→30 and 30→0 min are longer than two 5-min intervals');
  assert.equal(raw.thresholds[0].key, 'sw.if.in_errors_high');
  const long = await service.history(admin, deviceA, errorsItem.id, { instance: '1', from: minutesAgo(10 * 24 * 60).toISOString() });
  assert.equal(long.resolution, 'HOURLY');
});

test('unlink archives the device\'s items and rules (history kept); relinking reuses them', async () => {
  const sw = await builtIn('switch-interfaces-snmp');
  const before = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceA, key: 'sw.if.in_errors' } } });
  const result = await service.unlink(admin, sw.id, deviceA);
  assert.equal(result.archivedItems, 2, 'its traffic counters were shared from Generic, not its own');
  assert.equal(result.archivedRules, 2);
  assert.ok(await prisma.metricSample.count({ where: { itemId: before!.id } }) > 0, 'samples stay');
  assert.equal((await service.link(admin, sw.id, [deviceA])).results[0].status, 'LINKED');
  const after = await prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId: deviceA, key: 'sw.if.in_errors' } } });
  assert.equal(after!.id, before!.id);
  assert.equal(after!.archivedAt, null);
});

test('link-time dedupe: a shared source is handed back when its owner is unlinked or disables it', async () => {
  const generic = await builtIn('generic-snmp-device');
  const sw = await builtIn('switch-interfaces-snmp');
  const active = async () => prisma.metricItem.findMany({ where: { deviceId: deviceA, archivedAt: null }, orderBy: { key: 'asc' } });
  const pollers = (rows: Array<{ oid: string; enabled: boolean }>, oid: string) => rows.filter((row) => row.oid === oid && row.enabled).length;
  const IN_OCTETS = '1.3.6.1.2.1.31.1.1.1.6';

  // Generic (the owner) goes: Switch polls the traffic counters itself.
  await service.unlink(admin, generic.id, deviceA);
  let rows = await active();
  assert.deepEqual(rows.map((row) => row.key), ['sw.if.in_errors', 'sw.if.in_octets', 'sw.if.oper_status', 'sw.if.out_octets']);

  // Generic comes back: now the newer link, it shares Switch's counters instead of polling them twice.
  const relinked = await service.link(admin, generic.id, [deviceA]);
  assert.equal(relinked.results[0].status, 'LINKED');
  rows = await active();
  assert.deepEqual(rows.map((row) => row.key), ['sw.if.in_errors', 'sw.if.in_octets', 'sw.if.oper_status', 'sw.if.out_octets', 'sys.uptime']);
  assert.equal(pollers(rows, IN_OCTETS), 1);

  // The owner disables its copy on this device: Generic takes the source over, still one poller.
  await service.updateOverride(admin, deviceA, 'items', 'sw.if.in_octets', { enabled: false });
  rows = await active();
  assert.equal(pollers(rows, IN_OCTETS), 1);
  assert.equal(rows.find((row) => row.oid === IN_OCTETS && row.enabled)!.key, 'if.in_octets');

  // Re-enabled: the older link (Switch) owns it again and Generic's copy is archived.
  await service.updateOverride(admin, deviceA, 'items', 'sw.if.in_octets', { reset: ['enabled'] });
  rows = await active();
  assert.equal(pollers(rows, IN_OCTETS), 1);
  assert.equal(rows.find((row) => row.oid === IN_OCTETS && row.enabled)!.key, 'sw.if.in_octets');
  const view = await service.device(admin, deviceA);
  assert.equal(view.items.filter((item) => item.oid === IN_OCTETS).length, 1, 'the Metrics tab lists the source once');
});

test('a sharing link keeps the owner\'s interval and retention, and the device view names the owning template and who shares the item (sharedWith)', async () => {
  const PKTS = '1.3.6.1.2.1.31.1.1.1.11';
  const owner = await service.create(admin, { name: 'IT metrics pkts owner', definition: { items: [{ key: 'own.pkts', name: 'Packets in', oid: PKTS, perInterface: true, valueType: 'COUNTER', unit: 'pps', intervalMinutes: 5, retentionDays: 7 }], rules: [] } });
  const sharer = await service.create(admin, { name: 'IT metrics pkts sharer', definition: {
    items: [{ key: 'share.pkts', name: 'Packets in (sharer)', oid: PKTS, perInterface: true, valueType: 'COUNTER', unit: 'pps', intervalMinutes: 15, retentionDays: 30 }],
    rules: [{ key: 'share.pkts_high', name: 'Packets above 1000/s', itemKey: 'share.pkts', function: 'AVG', windowMinutes: 15, operator: 'GT', threshold: 1000, severity: 'WARNING' }],
  } });
  assert.equal((await service.link(admin, owner.id, [deviceB])).results[0].status, 'LINKED');
  assert.equal((await service.link(admin, sharer.id, [deviceB])).results[0].status, 'LINKED');
  const view = await service.device(admin, deviceB);
  const shared = view.items.filter((item) => item.oid === PKTS);
  assert.equal(shared.length, 1, 'one poller for the source');
  assert.equal(shared[0].key, 'own.pkts');
  assert.deepEqual([shared[0].intervalMinutes, shared[0].retentionDays], [5, 7], 'the owner\'s interval and retention, not the sharer\'s 15 min / 30 d');
  assert.deepEqual([shared[0].templateId, shared[0].templateName], [owner.id, 'IT metrics pkts owner'], 'the owning template sets the interval');
  assert.deepEqual(shared[0].sharedWith, [{ templateId: sharer.id, templateName: 'IT metrics pkts sharer', key: 'share.pkts' }]);
  assert.equal('sharedFrom' in shared[0], false);
  assert.ok(view.items.filter((item) => item.oid !== PKTS).every((item) => item.sharedWith.every((entry) => entry.templateId !== sharer.id)));
  assert.equal(view.rules.find((rule) => rule.key === 'share.pkts_high')!.itemKey, 'own.pkts');
});

test('when the owner goes and the sharer cannot take the key over, its rules are disabled (not left on the archived item) and the link is FAILED', async () => {
  const owner = (await prisma.metricTemplate.findFirst({ where: { name: 'IT metrics pkts owner' } }))!;
  const sharer = (await prisma.metricTemplate.findFirst({ where: { name: 'IT metrics pkts sharer' } }))!;
  // A third template takes the sharer's key for another source (allowed: the sharer has no row for that key).
  const squatter = await service.create(admin, { name: 'IT metrics pkts squatter', definition: { items: [{ key: 'share.pkts', name: 'Unicast packets out', oid: '1.3.6.1.2.1.31.1.1.1.11.999', perInterface: false, valueType: 'COUNTER', unit: 'pps', intervalMinutes: 5 }], rules: [] } });
  assert.equal((await service.link(admin, squatter.id, [deviceB])).results[0].status, 'LINKED');
  const rule = (await prisma.metricAlertRule.findUnique({ where: { deviceId_key: { deviceId: deviceB, key: 'share.pkts_high' } } }))!;
  await prisma.metricRuleState.create({ data: { ruleId: rule.id, instance: '1', state: 'OK', since: new Date(), lastEvaluatedAt: new Date() } });

  await service.unlink(admin, owner.id, deviceB);
  const stranded = (await prisma.metricAlertRule.findUnique({ where: { id: rule.id }, include: { item: true } }))!;
  assert.ok(stranded.item.archivedAt, 'still references the former owner\'s archived item');
  assert.equal(stranded.enabled, false, 'but is disabled, so it never evaluates an item nobody polls');
  assert.equal(await prisma.metricRuleState.count({ where: { ruleId: rule.id } }), 0);
  const failed = (await service.device(admin, deviceB)).links.find((link) => link.templateId === sharer.id)!;
  assert.deepEqual([failed.status, failed.lastErrorCode], ['FAILED', 'METRIC_KEY_CONFLICT']);
  const templateView = (await service.get(admin, sharer.id)).links.find((link) => link.deviceId === deviceB)!;
  assert.deepEqual([templateView.status, templateView.lastErrorCode], ['FAILED', 'METRIC_KEY_CONFLICT']);

  // The conflict goes: the sharer polls the source itself and its rule is enabled again, on its own item.
  await service.unlink(admin, squatter.id, deviceB);
  const healed = (await prisma.metricAlertRule.findUnique({ where: { id: rule.id }, include: { item: true } }))!;
  assert.equal(healed.enabled, true);
  assert.deepEqual([healed.item.key, healed.item.archivedAt, healed.item.intervalMinutes, healed.item.retentionDays], ['share.pkts', null, 15, 30]);
  const ok = (await service.device(admin, deviceB)).links.find((link) => link.templateId === sharer.id)!;
  assert.deepEqual([ok.status, ok.lastErrorCode], ['OK', null]);
});
