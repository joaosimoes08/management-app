import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ConflictException } from '@nestjs/common';
import { OperationsService } from './operations.service';
import { AlertSeverityDto, UpsertOperationalAlert } from './dto';
import { alertEvent } from './alert-events';
import { memoryAlertDb } from './memory-alerts.test-helper';

const admin = { id: 'admin', roles: ['ADMIN'] } as never;
const candidate = (overrides: Partial<UpsertOperationalAlert> = {}): UpsertOperationalAlert => ({ dedupKey: 'snmp:unreachable:sw-1', source: 'SNMP_POLL', severity: AlertSeverityDto.HIGH, siteId: 'site-1', entityType: 'Device', entityId: 'sw-1', title: 'Equipamento sem resposta', detail: '3 polls falharam', actionHref: '/snmp', ...overrides });

function setup(initial: any[] = []) {
  const db = memoryAlertDb(initial);
  const events: any[] = []; const opened: any[] = [];
  (db.prisma as any).device = { findMany: async () => [] };
  const access = { assertSite: async () => undefined, assertDevice: async () => undefined };
  const service = new OperationsService(db.prisma as never, access as never, {} as never, db.audit as never, { alertOpened: (alert: any) => opened.push(alert) } as never);
  (service as any).publish = async (event: any) => { events.push(event); };
  return { ...db, service, events, opened };
}

// ── H1: capacity alert visibility for non-admins ──────────────────────────────────────────────────────────────────
test('H1: a non-admin with access sees Subnet, Rack and NetAppIntegration capacity alerts; without access they stay hidden', async () => {
  const checks: string[] = [];
  const allow = {
    assertSite: async () => undefined,
    assertRack: async (_user: unknown, action: string, id: string) => { checks.push(`rack:${action}:${id}`); },
  };
  const ipam = { assertSubnet: async (_user: unknown, action: string, id: string) => { checks.push(`subnet:${action}:${id}`); } };
  const viewer = { id: 'viewer', roles: ['READ_ONLY'] } as never;
  const service = new OperationsService({} as never, allow as never, ipam as never, {} as never);
  const see = (alert: any) => (service as any).canSeeAlert(viewer, alert);
  assert.equal(await see({ siteId: 'site-1', entityType: 'Subnet', entityId: 'subnet-1' }), true);
  assert.equal(await see({ siteId: 'site-1', entityType: 'Rack', entityId: 'rack-1' }), true);
  assert.equal(await see({ siteId: 'site-1', entityType: 'NetAppIntegration', entityId: 'site-1' }), true);
  assert.deepEqual(checks, ['subnet:READ:subnet-1', 'rack:READ:rack-1']);

  const deny = async () => { throw new Error('no access'); };
  const denied = new OperationsService({} as never, { assertSite: async () => undefined, assertRack: deny } as never, { assertSubnet: deny } as never, {} as never);
  assert.equal(await (denied as any).canSeeAlert(viewer, { siteId: 'site-1', entityType: 'Subnet', entityId: 'subnet-1' }), false);
  assert.equal(await (denied as any).canSeeAlert(viewer, { siteId: 'site-1', entityType: 'Rack', entityId: 'rack-1' }), false);
  const noSite = new OperationsService({} as never, { assertSite: deny } as never, {} as never, {} as never);
  assert.equal(await (noSite as any).canSeeAlert(viewer, { siteId: 'site-1', entityType: 'NetAppIntegration', entityId: 'site-1' }), false, 'NetApp follows the site');
});

test('H1: an unknown entity type fails closed: a site reader does not see it, ADMIN does', async () => {
  const service = new OperationsService({} as never, { assertSite: async () => undefined } as never, {} as never, {} as never);
  const alert = { siteId: 'site-1', entityType: 'SomethingNew', entityId: 'x' };
  assert.equal(await (service as any).canSeeAlert({ id: 'viewer', roles: ['READ_ONLY'] }, alert), false, 'site access alone is not enough');
  assert.equal(await (service as any).canSeeAlert({ id: 'op', roles: ['NETWORK_OPERATOR'] }, alert), false);
  assert.equal(await (service as any).canSeeAlert({ id: 'admin', roles: ['ADMIN'] }, alert), true);
  assert.deepEqual(await (service as any).filterVisibleAlerts({ id: 'viewer', roles: ['READ_ONLY'] }, [alert, { siteId: 'site-1', entityType: null, entityId: null }]), [{ siteId: 'site-1', entityType: null, entityId: null }]);
});

// ── H2 + L4: manual resolve sticks; auto-resolve is distinguishable and audited ─────────────────────────────────────
test('H2: a manual resolve holds while the condition persists, and reopens after the condition cleared and came back', async () => {
  const { service, byKey, events } = setup();
  await service.reconcileSource('SNMP_POLL', [candidate()]);
  const id = byKey('snmp:unreachable:sw-1').id;
  await service.resolve(admin, id, { reason: 'visto' });
  assert.equal(byKey('snmp:unreachable:sw-1').resolutionKind, 'MANUAL');

  const held = await service.reconcileSource('SNMP_POLL', [candidate()]);
  assert.equal(held.held, 1);
  assert.equal(byKey('snmp:unreachable:sw-1').status, 'RESOLVED', 'not reopened while the device stays down');

  await service.reconcileSource('SNMP_POLL', []); // device answers again
  assert.ok(byKey('snmp:unreachable:sw-1').clearedAt, 'condition cleared is remembered');
  assert.equal(byKey('snmp:unreachable:sw-1').resolutionKind, 'MANUAL', 'still the manual resolve');

  events.length = 0;
  await service.reconcileSource('SNMP_POLL', [candidate()]); // down again: a new episode
  const row = byKey('snmp:unreachable:sw-1');
  assert.equal(row.status, 'OPEN');
  assert.equal(row.resolutionKind, null);
  assert.equal(events[0].change, 'reopened');
});

test('H2: a manually resolved alert reopens when the candidate reports an occurrence after the resolve', async () => {
  const resolvedAt = new Date(Date.now() - 60_000);
  const { service, byKey } = setup([{ dedupKey: 'snmp:trap:x', source: 'SNMP_TRAP', severity: 'HIGH', title: 'T', status: 'RESOLVED', resolutionKind: 'MANUAL', resolvedAt, resolvedById: 'u' }]);
  await service.reconcileSource('SNMP_TRAP', [candidate({ dedupKey: 'snmp:trap:x', source: 'SNMP_TRAP', occurredAt: new Date(resolvedAt.getTime() - 1000) })], undefined, false);
  assert.equal(byKey('snmp:trap:x').status, 'RESOLVED', 'an older occurrence does not undo the resolve');
  await service.reconcileSource('SNMP_TRAP', [candidate({ dedupKey: 'snmp:trap:x', source: 'SNMP_TRAP', occurredAt: new Date() })], undefined, false);
  assert.equal(byKey('snmp:trap:x').status, 'OPEN');
});

test('L4: auto-resolve records resolutionKind AUTO, no user, an audit entry and a resolved event', async () => {
  const { service, byKey, audits, events } = setup([{ id: 'a1', dedupKey: 'snmp:unreachable:sw-9', source: 'SNMP_POLL', severity: 'HIGH', title: 'Down', status: 'ACKNOWLEDGED', siteId: 'site-1' }]);
  const result = await service.reconcileSource('SNMP_POLL', []);
  assert.equal(result.resolved, 1);
  const row = byKey('snmp:unreachable:sw-9');
  assert.equal(row.status, 'RESOLVED');
  assert.equal(row.resolutionKind, 'AUTO');
  assert.equal(row.resolvedById, null);
  assert.deepEqual(audits.map((entry) => [entry.action, entry.entityId, entry.userId]), [['OPERATIONAL_ALERT_AUTO_RESOLVED', 'a1', undefined]]);
  assert.equal(audits[0].metadata.previousStatus, 'ACKNOWLEDGED');
  assert.deepEqual([events[0].type, events[0].change, events[0].status], ['alert.updated', 'resolved', 'RESOLVED']);
});

test('L4: an alert a user resolves during the pass is not reported as auto-resolved', async () => {
  const { service, prisma, audits } = setup([{ id: 'a1', dedupKey: 'k1', source: 'S', severity: 'HIGH', title: 'A' }, { id: 'a2', dedupKey: 'k2', source: 'S', severity: 'HIGH', title: 'B' }]);
  const findMany = prisma.operationalAlert.findMany;
  // the user resolves a2 right after the reconciler read the stale list
  prisma.operationalAlert.findMany = async (args: any) => { const result = await findMany(args); if (args?.where?.status?.not === 'RESOLVED') await prisma.operationalAlert.updateMany({ where: { id: 'a2' }, data: { status: 'RESOLVED', resolutionKind: 'MANUAL', resolvedById: 'u' } }); return result; };
  const result = await service.reconcileSource('S', []);
  assert.equal(result.resolved, 1);
  assert.deepEqual(audits.map((entry) => entry.entityId), ['a1']);
});

// ── PB-2/M4: only real changes are written ────────────────────────────────────────────────────────────────────────
test('M4: an unchanged candidate writes and publishes nothing and leaves lastOccurredAt alone', async () => {
  const last = new Date('2026-11-28T10:00:00Z');
  const { service, calls, events, byKey } = setup([{ ...candidate(), lastOccurredAt: last }]);
  await service.reconcileSource('SNMP_POLL', [candidate()]);
  await service.reconcileSource('SNMP_POLL', [candidate()]);
  assert.equal(calls.update + calls.updateMany, 0);
  assert.equal(events.length, 0);
  assert.equal(byKey('snmp:unreachable:sw-1').lastOccurredAt, last);
});

test('M4: a detail-only change is stored but not pushed, and does not bump lastOccurredAt', async () => {
  const last = new Date('2026-11-28T10:00:00Z');
  const { service, events, byKey } = setup([{ ...candidate(), lastOccurredAt: last }]);
  await service.reconcileSource('SNMP_POLL', [candidate({ detail: '4 polls falharam' })]);
  assert.equal(byKey('snmp:unreachable:sw-1').detail, '4 polls falharam');
  assert.equal(byKey('snmp:unreachable:sw-1').lastOccurredAt, last);
  assert.equal(events.length, 0);
});

test('M4: a higher occurrence count is a repeat: lastOccurredAt follows occurredAt and change is repeated', async () => {
  const at = new Date('2026-11-28T11:00:00Z');
  const { service, events, byKey } = setup([{ ...candidate({ dedupKey: 'snmp:trap:g', source: 'SNMP_TRAP' }), occurrenceCount: 2, lastOccurredAt: new Date('2026-11-28T10:00:00Z') }]);
  await service.reconcileSource('SNMP_TRAP', [candidate({ dedupKey: 'snmp:trap:g', source: 'SNMP_TRAP', occurrenceCount: 3, occurredAt: at })], undefined, false);
  assert.equal(byKey('snmp:trap:g').occurrenceCount, 3);
  assert.equal(byKey('snmp:trap:g').lastOccurredAt, at);
  assert.equal(events[0].change, 'repeated');
});

// ── H4 + L2: escalation ───────────────────────────────────────────────────────────────────────────────────────────
test('H4: escalation publishes updated with the previous severity, clears read state and posts again', async () => {
  const { service, events, userStates, opened, byKey } = setup([{ id: 'a1', ...candidate({ severity: AlertSeverityDto.WARNING }) }]);
  userStates.push({ alertId: 'a1', userId: 'u1', readAt: new Date() });
  await service.reconcileSource('SNMP_POLL', [candidate({ severity: AlertSeverityDto.HIGH })]);
  assert.equal(byKey('snmp:unreachable:sw-1').severity, 'HIGH');
  assert.deepEqual([events[0].type, events[0].change, events[0].severity, events[0].previousSeverity], ['alert.updated', 'updated', 'HIGH', 'WARNING']);
  assert.equal(userStates[0].readAt, null);
  assert.equal(opened.length, 1);
});

test('H4: a title change publishes updated; a de-escalation does not clear read state', async () => {
  const read = new Date();
  const { service, events, userStates } = setup([{ id: 'a1', ...candidate() }]);
  userStates.push({ alertId: 'a1', userId: 'u1', readAt: read });
  await service.reconcileSource('SNMP_POLL', [candidate({ title: 'Novo título', severity: AlertSeverityDto.WARNING })]);
  assert.equal(events[0].change, 'updated');
  assert.equal(events[0].title, 'Novo título');
  assert.equal(userStates[0].readAt, read);
});

test('L2: escalation to CRITICAL wakes an acknowledged alert; escalation below CRITICAL keeps the acknowledgement quietly', async () => {
  const { service, byKey, opened } = setup([
    { ...candidate({ dedupKey: 'k-crit', severity: AlertSeverityDto.HIGH }), status: 'ACKNOWLEDGED', acknowledgedById: 'u' },
    { ...candidate({ dedupKey: 'k-high', severity: AlertSeverityDto.WARNING }), status: 'SNOOZED', snoozedUntil: new Date(Date.now() + 3_600_000) },
  ]);
  await service.reconcileSource('SNMP_POLL', [candidate({ dedupKey: 'k-crit', severity: AlertSeverityDto.CRITICAL }), candidate({ dedupKey: 'k-high', severity: AlertSeverityDto.HIGH })]);
  assert.equal(byKey('k-crit').status, 'OPEN');
  assert.equal(byKey('k-crit').acknowledgedById, null);
  assert.equal(byKey('k-high').status, 'SNOOZED');
  assert.deepEqual(opened.map((alert) => alert.dedupKey), ['k-crit']);
});

test('L2: upsert() applies the same wake rule as the reconciler: CRITICAL wakes ack/snooze, a lower escalation does not', async () => {
  const { service, byKey, opened, events } = setup([
    { ...candidate({ dedupKey: 'k-crit', severity: AlertSeverityDto.HIGH }), status: 'ACKNOWLEDGED', acknowledgedAt: new Date(), acknowledgedById: 'u' },
    { ...candidate({ dedupKey: 'k-snoozed', severity: AlertSeverityDto.HIGH }), status: 'SNOOZED', snoozedUntil: new Date(Date.now() + 3_600_000), snoozeReason: 'later' },
    { ...candidate({ dedupKey: 'k-high', severity: AlertSeverityDto.WARNING }), status: 'ACKNOWLEDGED', acknowledgedById: 'u' },
  ]);
  await service.upsert(candidate({ dedupKey: 'k-crit', severity: AlertSeverityDto.CRITICAL }));
  await service.upsert(candidate({ dedupKey: 'k-snoozed', severity: AlertSeverityDto.CRITICAL }));
  await service.upsert(candidate({ dedupKey: 'k-high', severity: AlertSeverityDto.HIGH }));
  assert.equal(byKey('k-crit').status, 'OPEN');
  assert.equal(byKey('k-crit').acknowledgedById, null);
  assert.equal(byKey('k-snoozed').status, 'OPEN');
  assert.equal(byKey('k-snoozed').snoozedUntil, null);
  assert.equal(byKey('k-high').status, 'ACKNOWLEDGED');
  assert.deepEqual(opened.map((alert) => alert.dedupKey), ['k-crit', 'k-snoozed']);
  assert.equal(events.find((event) => event.alertId === byKey('k-crit').id)?.change, 'updated');
});

test('quietKeys: an alert opened through reconcileSource with a quiet key is published in the app but not posted', async () => {
  const { service, byKey, opened, events } = setup();
  await service.reconcileSource('SNMP_POLL', [candidate({ dedupKey: 'quiet' }), candidate({ dedupKey: 'loud' })], undefined, true, [], [], ['quiet']);
  assert.equal(byKey('quiet').status, 'OPEN');
  assert.deepEqual(opened.map((alert) => alert.dedupKey), ['loud']);
  assert.equal(events.filter((event) => event.change === 'opened').length, 2);
});

// ── L3: reopen is a new episode ───────────────────────────────────────────────────────────────────────────────────
test('L3: an auto-resolved alert that comes back restarts firstOccurredAt and the count, and is audited as reopened', async () => {
  const first = new Date('2026-10-01T00:00:00Z');
  const { service, byKey, audits, userStates } = setup([{ id: 'a1', ...candidate(), status: 'RESOLVED', resolutionKind: 'AUTO', resolvedAt: new Date('2026-11-01T00:00:00Z'), firstOccurredAt: first, occurrenceCount: 40 }]);
  userStates.push({ alertId: 'a1', userId: 'u1', readAt: new Date() });
  await service.reconcileSource('SNMP_POLL', [candidate()]);
  const row = byKey('snmp:unreachable:sw-1');
  assert.equal(row.status, 'OPEN');
  assert.equal(row.occurrenceCount, 1);
  assert.ok(row.firstOccurredAt > first);
  assert.equal(userStates[0].readAt, null);
  assert.equal(audits[0].action, 'OPERATIONAL_ALERT_REOPENED');
});

// ── M5: caps never block auto-resolve ─────────────────────────────────────────────────────────────────────────────
test('M5: keys left out by a cap stay open while every other stale alert of the source still resolves', async () => {
  const { service, byKey } = setup([
    { ...candidate({ dedupKey: 'shown' }) },
    { ...candidate({ dedupKey: 'over-cap' }) },
    { ...candidate({ dedupKey: 'gone' }) },
  ]);
  const result = await service.reconcileSource('SNMP_POLL', [candidate({ dedupKey: 'shown' })], undefined, true, [], ['over-cap']);
  assert.equal(result.resolved, 1);
  assert.equal(byKey('over-cap').status, 'OPEN');
  assert.equal(byKey('gone').status, 'RESOLVED');
});

// ── M2: state guards and the snooze-expiry race ───────────────────────────────────────────────────────────────────
test('M2: acknowledge, snooze and resolve are refused with 409 on a resolved alert', async () => {
  const { service } = setup([{ id: 'a1', dedupKey: 'k', source: 'S', severity: 'HIGH', title: 'T', status: 'RESOLVED' }]);
  for (const action of [() => service.acknowledge(admin, 'a1'), () => service.snooze(admin, 'a1', { durationHours: 1 }), () => service.resolve(admin, 'a1', { reason: 'x' })]) {
    const error = await action().catch((caught) => caught);
    assert.ok(error instanceof ConflictException);
    assert.equal((error.getResponse() as any).code, 'ALERT_STATE_CHANGED');
    assert.equal((error.getResponse() as any).status, 'RESOLVED');
  }
});

test('M2: a state change between the read and the write is not overwritten (resolve wins over a late acknowledge)', async () => {
  const { service, prisma, byKey } = setup([{ id: 'a1', dedupKey: 'k', source: 'S', severity: 'HIGH', title: 'T', status: 'OPEN' }]);
  const findUnique = prisma.operationalAlert.findUnique;
  let first = true;
  prisma.operationalAlert.findUnique = async (args: any) => {
    const row = await findUnique(args);
    if (first) { first = false; await prisma.operationalAlert.updateMany({ where: { id: 'a1' }, data: { status: 'RESOLVED', resolutionKind: 'MANUAL' } }); }
    return row;
  };
  await assert.rejects(service.acknowledge(admin, 'a1'), ConflictException);
  assert.equal(byKey('k').status, 'RESOLVED');
});

test('M2: an expired snooze that was re-snoozed or resolved meanwhile is not reopened', async () => {
  const now = new Date('2026-11-28T12:00:00Z');
  const { service, prisma, byKey, events } = setup([
    { id: 'a1', dedupKey: 'k1', source: 'S', severity: 'HIGH', title: 'A', status: 'SNOOZED', snoozedUntil: new Date('2026-11-28T11:00:00Z') },
    { id: 'a2', dedupKey: 'k2', source: 'S', severity: 'HIGH', title: 'B', status: 'SNOOZED', snoozedUntil: new Date('2026-11-28T11:00:00Z') },
  ]);
  const findMany = prisma.operationalAlert.findMany;
  prisma.operationalAlert.findMany = async (args: any) => {
    const result = await findMany(args);
    await prisma.operationalAlert.updateMany({ where: { id: 'a2' }, data: { snoozedUntil: new Date('2026-11-29T00:00:00Z') } }); // re-snoozed by a user
    return result;
  };
  const result = await service.reopenExpiredSnoozes(now);
  assert.equal(result.reopened, 1);
  assert.equal(byKey('k1').status, 'OPEN');
  assert.equal(byKey('k2').status, 'SNOOZED');
  assert.deepEqual(events.map((event) => [event.alertId, event.change, event.status]), [['a1', 'updated', 'OPEN']]);
});

// ── M1: Redis subscriber recovers after a failed boot ─────────────────────────────────────────────────────────────
test('M1: the subscriber subscribes on a later attempt after Redis was down at boot, and events are delivered locally meanwhile', async () => {
  const service = new OperationsService({} as never, {} as never, {} as never, {} as never);
  let up = false; const subscribed: string[] = [];
  const subscriber: any = { status: 'wait', connect: async () => { if (!up) { subscriber.status = 'end'; throw new Error('ECONNREFUSED'); } subscriber.status = 'ready'; }, subscribe: async (channel: string) => { subscribed.push(channel); } };
  const published: string[] = [];
  (service as any).subscriber = subscriber;
  (service as any).publisher = { status: 'ready', publish: async (_channel: string, value: string) => { published.push(value); } };
  await (service as any).ensureSubscribed();
  assert.equal((service as any).subscriptionEstablished, false);

  const local: any[] = [];
  const sub = (service as any).events.subscribe((event: any) => local.push(event));
  await (service as any).publish({ type: 'alert.updated', alertId: 'x', occurredAt: 'now' });
  assert.equal(published.length, 1);
  assert.equal(local.length, 1, 'delivered locally because the Redis copy would never come back');

  up = true;
  await (service as any).ensureSubscribed();
  assert.equal((service as any).subscriptionEstablished, true);
  assert.deepEqual(subscribed, ['mgmt:operations:events']);
  await (service as any).publish({ type: 'alert.updated', alertId: 'y', occurredAt: 'now' });
  assert.equal(local.length, 1, 'once subscribed, the event arrives through Redis only (no duplicate)');
  sub.unsubscribe();
});

test('M1: Redis still down at the first retry (status reconnecting) does not wedge the subscriber; it subscribes once Redis is back', async () => {
  const service = new OperationsService({} as never, {} as never, {} as never, {} as never);
  const subscribed: string[] = [];
  // ioredis: the boot connect fails, then the client sits in 'reconnecting' while it retries on its own.
  const subscriber: any = { status: 'wait', connect: async () => { subscriber.status = 'reconnecting'; throw new Error('ECONNREFUSED'); }, subscribe: async (channel: string) => { subscribed.push(channel); } };
  (service as any).subscriber = subscriber;
  await (service as any).ensureSubscribed(); // boot
  await (service as any).ensureSubscribed(); // first 10 s retry: still reconnecting, nothing to await
  await (service as any).ensureSubscribed(); // second retry (outage longer than 20 s)
  assert.equal((service as any).subscribing, undefined, 'a finished attempt must not stay cached');
  assert.equal((service as any).subscriptionEstablished, false);

  subscriber.status = 'ready'; // Redis is back; the 'ready' handler calls ensureSubscribed()
  await (service as any).ensureSubscribed();
  assert.equal((service as any).subscriptionEstablished, true);
  assert.deepEqual(subscribed, ['mgmt:operations:events']);
});

// ── AF-F7: event payload contract ─────────────────────────────────────────────────────────────────────────────────
test('AF-F7: every alert event carries change, severity, title, alertId and a link path', async () => {
  const { service, events } = setup();
  await service.reconcileSource('SNMP_POLL', [candidate({ actionHref: undefined })]);
  const event = events[0];
  assert.deepEqual(Object.keys(event).sort(), ['alertId', 'change', 'occurredAt', 'severity', 'siteId', 'source', 'status', 'title', 'type', 'href'].sort());
  assert.deepEqual([event.type, event.change, event.severity, event.title, event.status], ['alert.upserted', 'opened', 'HIGH', 'Equipamento sem resposta', 'OPEN']);
  assert.equal(event.href, '/infraestrutura/equipamentos/sw-1?siteId=site-1', 'a device alert without its own link opens the device');

  const row = { id: 'a', siteId: null, source: 'SYSTEM_HEALTH', severity: 'CRITICAL', status: 'OPEN', title: 'Redis', actionHref: null, entityType: null, entityId: null };
  assert.equal(alertEvent(row, 'updated', new Date()).href, '/alertas', 'no link of its own: the alerts page');
  assert.equal(alertEvent({ ...row, actionHref: '/definicoes?tab=system' }, 'resolved', new Date()).type, 'alert.updated');
  assert.equal(alertEvent(row, 'reopened', new Date(), null, 'HIGH').previousSeverity, 'HIGH');
  assert.equal('previousSeverity' in alertEvent(row, 'repeated', new Date(), null, 'CRITICAL'), false, 'only when it changed');
});

test('AF-F5: markRead stores per-user read state for a visible alert only', async () => {
  const { service, userStates } = setup([{ id: 'a1', dedupKey: 'k', source: 'S', severity: 'HIGH', title: 'T' }]);
  await service.markRead({ id: 'u1', roles: ['ADMIN'] } as never, 'a1');
  assert.equal(userStates.length, 1);
  assert.ok(userStates[0].readAt instanceof Date);
  await assert.rejects(service.markRead({ id: 'u1', roles: ['ADMIN'] } as never, 'missing'), /Alerta não encontrado/);
});
