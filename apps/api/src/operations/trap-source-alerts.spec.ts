import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { collectTrapSourceAlerts, planTrapSourceAlerts, TRAP_SOURCE_ALERT_SOURCE, TRAP_SOURCE_AMBIGUOUS_ENTITY, trapSourceDedupKey, trapSourceDeviceMap } from './trap-alerts';
import { OperationsService } from './operations.service';

// SNMP Phase 1 step 2: UNMATCHED and REJECTED traps raise one WARNING alert per source IP.
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
const row = (sourceAddress: string, status: string, count: number, minutesAgo: number, errorCode: string | null = null) => ({ sourceAddress, status, errorCode, count, lastAt: at(minutesAgo) });

test('one alert per source IP, whatever the number of bad traps', () => {
  const plan = planTrapSourceAlerts([
    row('10.0.0.5', 'UNMATCHED', 40, 3),
    row('10.0.0.5', 'REJECTED', 12, 1, 'SNMP_TRAP_UNKNOWN_USER'),
    row('10.0.0.5', 'REJECTED', 2, 2, 'SNMP_V2C_DISABLED'),
    row('10.0.0.9', 'REJECTED', 1, 10, 'SNMP_TRAP_AUTH_FAILED'),
  ], new Map(), new Map([['10.0.0.5', { siteId: 'site-1', name: 'SW-01' }]]));
  assert.deepEqual(plan.candidates.map((alert) => alert.dedupKey), [trapSourceDedupKey('10.0.0.5'), trapSourceDedupKey('10.0.0.9')]);
  const [first, second] = plan.candidates;
  assert.equal(first.source, TRAP_SOURCE_ALERT_SOURCE);
  assert.equal(first.severity, 'WARNING');
  assert.equal(first.siteId, 'site-1');
  assert.equal(first.occurrenceCount, 54);
  assert.match(first.title, /10\.0\.0\.5 \(SW-01\)/);
  assert.match(first.detail, /40 sem equipamento.*14 rejeitado\(s\) \(SNMP_TRAP_UNKNOWN_USER, SNMP_V2C_DISABLED\)/);
  assert.equal(second.siteId, null, 'unknown IP: global alert');
  assert.equal(plan.resolveMissing, true);
});

test('an accepted trap after the last bad one resolves the source; a later bad trap reopens it', () => {
  const accepted = new Map([['10.0.0.5', at(1)]]);
  const resolvedNow = planTrapSourceAlerts([row('10.0.0.5', 'REJECTED', 3, 5, 'SNMP_TRAP_UNKNOWN_USER')], accepted, new Map());
  assert.deepEqual(resolvedNow.candidates, []);
  assert.deepEqual(resolvedNow.resolveKeys, [trapSourceDedupKey('10.0.0.5')]);
  const again = planTrapSourceAlerts([row('10.0.0.5', 'REJECTED', 4, 0.5, 'SNMP_TRAP_UNKNOWN_USER')], accepted, new Map());
  assert.equal(again.candidates.length, 1);
});

test('a manual resolve holds until a new bad trap arrives after it', () => {
  const key = trapSourceDedupKey('10.0.0.5');
  assert.deepEqual(planTrapSourceAlerts([row('10.0.0.5', 'UNMATCHED', 3, 10)], new Map(), new Map(), new Map([[key, at(5)]])).candidates, []);
  assert.equal(planTrapSourceAlerts([row('10.0.0.5', 'UNMATCHED', 3, 1)], new Map(), new Map(), new Map([[key, at(5)]])).candidates.length, 1);
});

test('collectTrapSourceAlerts reads grouped counts, ignores self-tests and maps the site by management IP', async () => {
  const calls: any[] = [];
  const db = {
    snmpTrapEvent: { groupBy: async (args: any) => {
      calls.push(args);
      if (args.where.status.in.includes('UNMATCHED')) return [
        { sourceAddress: '10.0.0.5', status: 'REJECTED', errorCode: 'SNMP_TRAP_UNKNOWN_USER', _count: { _all: 2 }, _max: { receivedAt: at(1) } },
        { sourceAddress: '10.0.0.7', status: 'UNMATCHED', errorCode: null, _count: { _all: 1 }, _max: { receivedAt: at(3) } },
      ];
      return [{ sourceAddress: '10.0.0.7', _max: { receivedAt: at(2) } }];
    } },
    device: { findMany: async () => [{ managementIp: '10.0.0.5', siteId: 'site-1', name: 'SW-01' }] },
    operationalAlert: { findMany: async () => [] },
  };
  const result = await collectTrapSourceAlerts(db as never, at(24 * 60));
  assert.deepEqual(result.candidates.map((alert) => [alert.dedupKey, alert.siteId]), [[trapSourceDedupKey('10.0.0.5'), 'site-1']]);
  assert.deepEqual(result.resolveKeys, [trapSourceDedupKey('10.0.0.7')], '10.0.0.7 later sent an accepted trap');
  assert.deepEqual(calls[0].where.status.in, ['UNMATCHED', 'REJECTED']);
  assert.deepEqual(calls[0].where.OR, [{ category: null }, { category: { not: 'SELF_TEST' } }]);
  assert.deepEqual(calls[1].where.status.in, ['PENDING', 'PROCESSED', 'DISCOVERED']);
  assert.equal(result.resolveMissing, true);
});

test('no bad traps in 24 h: nothing to raise and open source alerts resolve', async () => {
  const db = { snmpTrapEvent: { groupBy: async () => [] }, device: { findMany: async () => [] }, operationalAlert: { findMany: async () => [] } };
  assert.deepEqual(await collectTrapSourceAlerts(db as never, at(24 * 60)), { candidates: [], resolveKeys: [], resolveMissing: true, stillActiveKeys: [] });
});

test('a source IP documented in two sites is logged and left without a site instead of picking the last one', () => {
  const warnings: Array<Record<string, unknown>> = [];
  const map = trapSourceDeviceMap([
    { managementIp: '10.0.0.1', siteId: 'site-b', name: 'sw-b' },
    { managementIp: '10.0.0.1', siteId: 'site-a', name: 'sw-a' },
    { managementIp: '10.0.0.2', siteId: 'site-a', name: 'sw-2' },
    { managementIp: null, siteId: 'site-a', name: 'no-ip' },
  ], (_message, meta) => warnings.push(meta), new Map());
  assert.deepEqual(map.get('10.0.0.1'), { siteId: null, name: 'sw-a / sw-b', ambiguous: true });
  assert.deepEqual(map.get('10.0.0.2'), { siteId: 'site-a', name: 'sw-2' });
  assert.equal(map.size, 2);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], { errorCode: 'SNMP_TRAP_SOURCE_AMBIGUOUS', sourceAddress: '10.0.0.1', siteIds: ['site-a', 'site-b'], devices: ['sw-a', 'sw-b'] });
  const plan = planTrapSourceAlerts([{ sourceAddress: '10.0.0.1', status: 'UNMATCHED', errorCode: null, count: 1, lastAt: new Date('2026-11-23T10:00:00Z') }], new Map(), map);
  assert.equal(plan.candidates[0].siteId, null);
  assert.equal(plan.candidates[0].entityType, TRAP_SOURCE_AMBIGUOUS_ENTITY, 'ambiguous alert is admin-only');
  assert.equal(plan.candidates[0].entityId, '10.0.0.1');
  const plain = planTrapSourceAlerts([{ sourceAddress: '10.0.0.2', status: 'UNMATCHED', errorCode: null, count: 1, lastAt: new Date('2026-11-23T10:00:00Z') }], new Map(), map);
  assert.equal(plain.candidates[0].entityType, null, 'single-site IP keeps the site-scoped alert');
});

test('SNMP_TRAP_SOURCE_AMBIGUOUS is logged once per IP until its sites or devices change', () => {
  const warnings: Array<Record<string, unknown>> = [];
  const warn = (_message: string, meta: Record<string, unknown>) => { warnings.push(meta); };
  const logged = new Map<string, string>();
  const two = [{ managementIp: '10.0.0.1', siteId: 'site-a', name: 'sw-a' }, { managementIp: '10.0.0.1', siteId: 'site-b', name: 'sw-b' }];
  for (let cycle = 0; cycle < 5; cycle += 1) trapSourceDeviceMap(two, warn, logged);
  assert.equal(warnings.length, 1, 'same ambiguity on every cycle: logged once');
  trapSourceDeviceMap([...two, { managementIp: '10.0.0.1', siteId: 'site-c', name: 'sw-c' }], warn, logged);
  assert.equal(warnings.length, 2, 'a third site is a change: logged again');
  assert.deepEqual(warnings[1].siteIds, ['site-a', 'site-b', 'site-c']);
  trapSourceDeviceMap([two[0]], warn, logged);
  trapSourceDeviceMap(two, warn, logged);
  assert.equal(warnings.length, 3, 'resolved and then ambiguous again: logged again');
});

test('a non-admin who sees only one of the two sites does not see the ambiguous alert or its device names', async () => {
  const map = trapSourceDeviceMap([
    { managementIp: '10.0.0.1', siteId: 'site-a', name: 'sw-a' },
    { managementIp: '10.0.0.1', siteId: 'site-b', name: 'sw-b' },
    { managementIp: '10.0.0.2', siteId: 'site-a', name: 'sw-2' },
  ], () => undefined, new Map());
  const lastAt = new Date('2026-11-23T10:00:00Z');
  const plan = planTrapSourceAlerts([
    { sourceAddress: '10.0.0.1', status: 'UNMATCHED', errorCode: null, count: 1, lastAt },
    { sourceAddress: '10.0.0.2', status: 'UNMATCHED', errorCode: null, count: 1, lastAt },
    { sourceAddress: '10.0.0.9', status: 'UNMATCHED', errorCode: null, count: 1, lastAt },
  ], new Map(), map);
  const stored = plan.candidates.map((alert, index) => ({ ...alert, id: `alert-${index}`, status: 'OPEN', userStates: [] }));
  const prisma = {
    site: { findMany: async () => [{ id: 'site-a' }, { id: 'site-b' }] },
    alertRule: { findMany: async () => [] },
    maintenanceWindow: { findMany: async () => [] },
    operationalAlert: { findMany: async () => stored },
    snmpJob: { findMany: async () => [] },
    snmpDrift: { findMany: async () => [] },
    snmpTrapEvent: { findMany: async () => [] },
  };
  const access = { assertSite: async (_user: unknown, _action: string, siteId: string) => { if (siteId !== 'site-a') throw new Error('forbidden'); } };
  const service = new OperationsService(prisma as never, access as never, {} as never, {} as never);
  const viewer = await service.list({ id: 'viewer', roles: ['VIEWER'] } as never);
  const titles = viewer.items.map((item: any) => item.title as string);
  assert.equal(titles.length, 1, 'the site-a alert only');
  assert.ok(titles.some((title) => title.includes('10.0.0.2 (sw-2)')));
  assert.ok(!titles.some((title) => title.includes('10.0.0.9')), 'L9: an unknown source IP (no site) is ADMIN-only too');
  assert.ok(!titles.some((title) => title.includes('10.0.0.1') || title.includes('sw-b')), 'ambiguous IP and the other site\'s device stay hidden');
  const admin = await service.list({ id: 'admin', roles: ['ADMIN'] } as never);
  assert.equal(admin.items.length, 3, 'admins still see the ambiguous alert');
});

// Guita #145 blocker: an already-OPEN trap-source alert must follow the IP's ambiguity (site visibility), both ways.
test('regression: an open trap-source alert moves to ADMIN-only when its IP becomes ambiguous, and back when it is not', async () => {
  const key = trapSourceDedupKey('10.0.0.1');
  const lastAt = new Date('2026-11-23T10:00:00Z');
  const bad = [{ sourceAddress: '10.0.0.1', status: 'UNMATCHED', errorCode: null, count: 1, lastAt }];
  const store = new Map<string, any>();
  const prisma = {
    site: { findMany: async () => [{ id: 'site-a' }, { id: 'site-b' }] },
    alertRule: { findMany: async () => [] },
    maintenanceWindow: { findMany: async () => [] },
    operationalAlert: {
      findUnique: async ({ where }: any) => store.get(where.dedupKey) ?? null,
      upsert: async ({ create }: any) => { const alert = { id: 'alert-1', userStates: [], ...create }; store.set(create.dedupKey, alert); return alert; },
      update: async ({ where, data }: any) => { const alert = [...store.values()].find((item) => item.id === where.id); for (const [field, value] of Object.entries(data)) if (value !== undefined) alert[field] = value; return alert; },
      create: async ({ data }: any) => { const alert = { id: 'alert-1', userStates: [], ...data }; store.set(data.dedupKey, alert); return alert; },
      // refreshOpen writes changed fields with a conditional updateMany by id
      updateMany: async ({ where, data }: any) => { const alert = typeof where.id === 'string' ? [...store.values()].find((item) => item.id === where.id && item.status !== 'RESOLVED') : undefined; if (!alert) return { count: 0 }; Object.assign(alert, data); return { count: 1 }; },
      findMany: async () => [...store.values()],
    },
    operationalAlertUserState: { updateMany: async () => ({ count: 0 }) },
    snmpJob: { findMany: async () => [] },
    snmpDrift: { findMany: async () => [] },
    snmpTrapEvent: { findMany: async () => [] },
  };
  const access = { assertSite: async (_user: unknown, _action: string, siteId: string) => { if (siteId !== 'site-a') throw new Error('forbidden'); } };
  const service = new OperationsService(prisma as never, access as never, {} as never, {} as never);
  (service as any).publish = async () => undefined;
  const viewer = { id: 'viewer', roles: ['VIEWER'] } as never;
  const admin = { id: 'admin', roles: ['ADMIN'] } as never;
  const reconcile = (devices: Array<{ managementIp: string; siteId: string; name: string }>) => {
    const plan = planTrapSourceAlerts(bad, new Map(), trapSourceDeviceMap(devices, () => undefined, new Map()));
    return service.reconcileSource(TRAP_SOURCE_ALERT_SOURCE, plan.candidates, undefined, plan.resolveMissing, plan.resolveKeys);
  };
  const swA = { managementIp: '10.0.0.1', siteId: 'site-a', name: 'sw-a' };
  const swB = { managementIp: '10.0.0.1', siteId: 'site-b', name: 'sw-b' };

  await reconcile([swA]);
  assert.equal(store.get(key).siteId, 'site-a');
  assert.equal(store.get(key).status, 'OPEN');
  assert.equal((await service.list(viewer)).items.length, 1, 'site-a viewer sees the single-site alert');

  // still OPEN, so this goes through the update branch, not upsert
  await reconcile([swA, swB]);
  const ambiguous = store.get(key);
  assert.equal(ambiguous.status, 'OPEN');
  assert.equal(ambiguous.siteId, null, 'leaves site-a');
  assert.equal(ambiguous.entityType, TRAP_SOURCE_AMBIGUOUS_ENTITY);
  assert.equal(ambiguous.entityId, '10.0.0.1');
  assert.equal((await service.list(viewer)).items.length, 0, 'site-a viewer no longer sees it');
  assert.equal((await service.list(admin)).items.length, 1, 'ADMIN still does');

  // ambiguity gone: back to the single device's site
  await reconcile([swB]);
  const restored = store.get(key);
  assert.equal(restored.siteId, 'site-b');
  assert.equal(restored.entityType, null);
  assert.equal(restored.entityId, null);
  assert.equal((await service.list(viewer)).items.length, 0, 'site-b is not visible to the site-a viewer');
  await reconcile([swA]);
  assert.equal(store.get(key).siteId, 'site-a');
  assert.equal((await service.list(viewer)).items.length, 1);
});

test('L9: a source IP with no known device is ADMIN-only (entityType set); a single-site device keeps the site check only', () => {
  const lastAt = new Date('2026-11-23T10:00:00Z');
  const map = trapSourceDeviceMap([{ managementIp: '10.0.0.2', siteId: 'site-a', name: 'sw-2' }], () => undefined, new Map());
  const plan = planTrapSourceAlerts([
    { sourceAddress: '10.0.0.2', status: 'UNMATCHED', errorCode: null, count: 1, lastAt },
    { sourceAddress: '10.0.0.9', status: 'UNMATCHED', errorCode: null, count: 2, lastAt },
  ], new Map(), map);
  const known = plan.candidates.find((alert) => alert.dedupKey === trapSourceDedupKey('10.0.0.2'))!;
  const unknown = plan.candidates.find((alert) => alert.dedupKey === trapSourceDedupKey('10.0.0.9'))!;
  assert.deepEqual([known.siteId, known.entityType], ['site-a', null]);
  assert.deepEqual([unknown.siteId ?? null, unknown.entityType, unknown.entityId], [null, TRAP_SOURCE_AMBIGUOUS_ENTITY, '10.0.0.9']);
  assert.equal(unknown.occurredAt?.getTime(), lastAt.getTime());
});

test('M5: over the trap-source cap the extra sources are kept as still active and resolveMissing stays on', () => {
  const lastAt = new Date('2026-11-23T10:00:00Z');
  const bad = Array.from({ length: 120 }, (_, n) => ({ sourceAddress: `10.1.0.${n}`, status: 'UNMATCHED', errorCode: null, count: 1, lastAt }));
  const plan = planTrapSourceAlerts(bad, new Map(), new Map());
  assert.equal(plan.candidates.length, 100);
  assert.equal(plan.stillActiveKeys.length, 20);
  assert.equal(plan.resolveMissing, true);
  assert.ok(!plan.stillActiveKeys.some((key) => plan.candidates.some((candidate) => candidate.dedupKey === key)));
});
