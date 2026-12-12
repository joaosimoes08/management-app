import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { after, before, describe, it } from 'node:test';
import * as snmp from 'net-snmp';
import { PrismaClient } from '@simoes/database';
import { encryptCredential, SnmpKeyring } from '@simoes/snmp-core';
import { createSnmpSession } from './client';
import { collectTemplateMetrics, pruneMetricHistory, rollupMetricTrends } from './metric-items';

// Metrics templates MVP: a real SNMP GET against an in-process agent, stored as samples and latest values, then rolled
// up into hourly/daily trends and pruned. Needs an isolated database (DATABASE_URL ending in _test); skipped otherwise.
const databaseUrl = process.env.DATABASE_URL ?? '';
const skip = /[_-]test(?:\?|$)/i.test(databaseUrl) ? false : 'needs DATABASE_URL of a *_test database';
const keyring: SnmpKeyring = { activeKeyId: 'test', keys: { test: Uint8Array.from(randomBytes(32)) } };
const deviceId = 'b8000000-0000-4000-8000-000000000001';
const IN_ERRORS = '1.3.6.1.2.1.2.2.1.14';
const otherDeviceId = 'b8000000-0000-4000-8000-000000000002';

function freeUdpPort() {
  return new Promise<number>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => { const address = socket.address(); socket.close(() => resolve(typeof address === 'object' ? address.port : 0)); });
  });
}

describe('template metric collection against a controlled agent', { skip }, () => {
  let prisma: PrismaClient;
  let agent: any;
  let port: number;
  const cleanup = async () => { await prisma.metricItem.deleteMany({ where: { deviceId: { in: [deviceId, otherDeviceId] } } }); await prisma.device.deleteMany({ where: { id: { in: [deviceId, otherDeviceId] } } }); };

  before(async () => {
    prisma = new PrismaClient();
    await cleanup();
    await prisma.device.createMany({ data: [{ id: deviceId, name: 'metrics-agent', type: 'SWITCH' }, { id: otherDeviceId, name: 'metrics-stub', type: 'SWITCH' }] });
    port = await freeUdpPort();
    agent = snmp.createAgent({ address: '127.0.0.1', port, disableAuthorization: false, accessControlModelType: snmp.AccessControlModelType.Simple, engineID: '8000b983800102030405060708090a0c' }, () => undefined);
    agent.getAuthorizer().addCommunity('metrics-community');
    agent.getAuthorizer().getAccessControlModel().setCommunityAccess('metrics-community', snmp.AccessLevel.ReadOnly);
    agent.registerProvider({ name: 'sysUpTime', type: snmp.MibProviderType.Scalar, oid: '1.3.6.1.2.1.1.3', scalarType: snmp.ObjectType.TimeTicks, maxAccess: snmp.MaxAccess['read-only'] });
    agent.registerProvider({
      name: 'ifTable', type: snmp.MibProviderType.Table, oid: '1.3.6.1.2.1.2.2.1', maxAccess: snmp.MaxAccess['not-accessible'],
      tableColumns: [
        { number: 1, name: 'ifIndex', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 8, name: 'ifOperStatus', type: snmp.ObjectType.Integer, maxAccess: snmp.MaxAccess['read-only'] },
        { number: 14, name: 'ifInErrors', type: snmp.ObjectType.Counter, maxAccess: snmp.MaxAccess['read-only'] },
      ],
      tableIndex: [{ columnName: 'ifIndex' }],
    });
    agent.getMib().setScalarValue('sysUpTime', 123456);
    agent.getMib().addTableRow('ifTable', [1, 1, 1000]);
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  after(async () => {
    await cleanup();
    await prisma.$disconnect();
    await new Promise<void>((resolve) => agent.close(() => resolve()));
  });

  it('collects gauges, counter rates and unsupported OIDs, then rolls up and prunes', async () => {
    const [uptime, errors, missing] = await Promise.all([
      prisma.metricItem.create({ data: { deviceId, key: 'sys.uptime', name: 'Uptime', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', scale: 0.01, unit: 's' } }),
      prisma.metricItem.create({ data: { deviceId, key: 'if.in_errors', name: 'In errors', oid: IN_ERRORS, perInterface: true, valueType: 'COUNTER', unit: 'errors/s' } }),
      prisma.metricItem.create({ data: { deviceId, key: 'cpu.idle', name: 'CPU idle', oid: '1.3.6.1.4.1.2021.11.11.0', valueType: 'GAUGE', unit: '%' } }),
    ]);
    const stored = { version: 'V2C', username: null, authProtocol: null, privProtocol: null, ...encryptCredential({ community: 'metrics-community' }, keyring) };
    const session = createSnmpSession('127.0.0.1', port, 1000, 0, stored as any, keyring);
    const interfaces = [{ ifIndex: 1, name: 'eth0', adminUp: true }];
    // Two polls 5 minutes apart, both inside the previous complete hour (so the rollup sees them).
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const t0 = new Date(hour - 50 * 60_000);
    const t1 = new Date(t0.getTime() + 300_000);
    try {
      const first = await collectTemplateMetrics(prisma, deviceId, session, interfaces, t0);
      assert.deepEqual(first, { items: 3, samples: 3, ok: 2, failed: 1 });
      assert.equal(await collectTemplateMetrics(prisma, deviceId, session, interfaces, new Date(t0.getTime() + 60_000)), null, 'nothing is due a minute later');
      agent.getMib().setTableSingleCell('ifTable', 14, [1], 4000);
      agent.getMib().setScalarValue('sysUpTime', 153456);
      await collectTemplateMetrics(prisma, deviceId, session, interfaces, t1);
    } finally { session.close(); }

    const samples = await prisma.metricSample.findMany({ where: { item: { deviceId } }, orderBy: [{ observedAt: 'asc' }] });
    const of = (itemId: string) => samples.filter((sample) => sample.itemId === itemId).map((sample) => [sample.outcome, sample.value]);
    assert.deepEqual(of(uptime.id), [['OK', 1234.56], ['OK', 1534.56]]);
    assert.deepEqual(of(errors.id), [['OK', 10]], 'first counter read only primes; then 3000 errors / 300 s');
    assert.deepEqual(of(missing.id), [['NO_SUCH_OBJECT', null], ['NO_SUCH_OBJECT', null]]);
    const instance = await prisma.metricItemInstance.findUnique({ where: { itemId_instance: { itemId: errors.id, instance: '1' } } });
    assert.equal(instance!.label, 'eth0');
    assert.equal(instance!.adminUp, true);
    assert.equal(instance!.lastRaw, '4000');
    assert.equal(instance!.lastValue, 10);
    assert.equal(instance!.lastOkAt!.getTime(), t1.getTime());

    await rollupMetricTrends(prisma);
    await rollupMetricTrends(prisma); // idempotent
    const trends = await prisma.metricTrend.findMany({ where: { itemId: uptime.id }, orderBy: { period: 'asc' } });
    assert.deepEqual(trends.map((trend) => [trend.period, trend.min, trend.avg, trend.max, trend.count]), [['HOUR', 1234.56, 1384.56, 1534.56, 2], ['DAY', 1234.56, 1384.56, 1534.56, 2]]);
    assert.equal(await prisma.metricTrend.count({ where: { itemId: missing.id } }), 0, 'failed reads are gaps, not zeros');

    // Retention: raw older than the item's 7 days goes; hourly older than 90 d and daily older than 730 d go.
    const day = 86_400_000;
    await prisma.metricSample.create({ data: { itemId: uptime.id, instance: '', observedAt: new Date(Date.now() - 8 * day), value: 1, outcome: 'OK' } });
    await prisma.metricTrend.createMany({ data: [
      { itemId: uptime.id, instance: '', period: 'HOUR', bucketStart: new Date(Date.now() - 91 * day), min: 1, avg: 1, max: 1, count: 1 },
      { itemId: uptime.id, instance: '', period: 'DAY', bucketStart: new Date(Date.now() - 100 * day), min: 1, avg: 1, max: 1, count: 1 },
    ] });
    const pruned = await pruneMetricHistory(prisma);
    assert.ok(pruned.raw >= 1 && pruned.hourly >= 1);
    assert.equal(await prisma.metricSample.count({ where: { itemId: uptime.id } }), 2, 'recent raw samples stay');
    assert.equal(await prisma.metricTrend.count({ where: { itemId: uptime.id, period: 'DAY' } }), 2, 'a 100-day-old daily trend stays (730 d)');
  });

  it('a counter rate after a timeout divides by the time since the last good read', async () => {
    const item = await prisma.metricItem.create({ data: { deviceId: otherDeviceId, key: 'if.in_octets', name: 'In', oid: '1.3.6.1.2.1.31.1.1.1.6', perInterface: true, valueType: 'COUNTER', unit: 'B/s', intervalMinutes: 5 } });
    const interfaces = [{ ifIndex: 1, name: 'eth0', adminUp: true }];
    const t0 = new Date('2026-12-12T10:00:00Z');
    const answer = (value: bigint) => async (_session: unknown, oids: string[]) => oids.map((oid) => ({ oid, type: snmp.ObjectType.Counter64, value: Buffer.from(value.toString(16).padStart(16, '0'), 'hex') }));
    const timeout = async () => { throw Object.assign(new Error('timed out'), { name: 'RequestTimedOutError' }); };
    await collectTemplateMetrics(prisma, otherDeviceId, {} as never, interfaces, t0, answer(0n));
    await collectTemplateMetrics(prisma, otherDeviceId, {} as never, interfaces, new Date(t0.getTime() + 300_000), timeout);
    const afterTimeout = await prisma.metricItemInstance.findUniqueOrThrow({ where: { itemId_instance: { itemId: item.id, instance: '1' } } });
    assert.equal(afterTimeout.lastOutcome, 'TIMEOUT');
    assert.equal(afterTimeout.lastRaw, '0', 'the last good raw value is kept');
    assert.equal(afterTimeout.lastOkAt!.getTime(), t0.getTime(), 'and so is the time it was read');
    await collectTemplateMetrics(prisma, otherDeviceId, {} as never, interfaces, new Date(t0.getTime() + 600_000), answer(60_000n));
    const samples = await prisma.metricSample.findMany({ where: { itemId: item.id }, orderBy: { observedAt: 'asc' } });
    assert.deepEqual(samples.map((sample) => [sample.outcome, sample.value]), [['TIMEOUT', null], ['OK', 100]], '60,000 B over 600 s, not over the 300 s since the timeout');
  });

  it('pruning first rolls up hours a missed pass skipped (beyond the 72 h lookback), then deletes only rolled-up raw rows', async () => {
    const item = await prisma.metricItem.create({ data: { deviceId: otherDeviceId, key: 'sys.uptime', name: 'Uptime', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', unit: 's', retentionDays: 7 } });
    const now = new Date('2026-12-12T12:30:00Z');
    const hoursAgo = (hours: number) => new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - hours * 3_600_000 + 60_000);
    // Watermark 100 h back: rollup passes missed for ~4 days (beyond the 72 h lookback).
    await prisma.metricItem.update({ where: { id: item.id }, data: { rolledUpUntil: hoursAgo(100) } });
    await prisma.metricSample.createMany({ data: [
      { itemId: item.id, instance: '', observedAt: hoursAgo(250), value: 3, outcome: 'OK' },
      { itemId: item.id, instance: '', observedAt: hoursAgo(90), value: 5, outcome: 'OK' },
      { itemId: item.id, instance: '', observedAt: hoursAgo(2), value: 7, outcome: 'OK' },
    ] });
    const result = await pruneMetricHistory(prisma, now);
    assert.ok(result.trends.hourly >= 2);
    const hourly = await prisma.metricTrend.findMany({ where: { itemId: item.id, period: 'HOUR' }, orderBy: { bucketStart: 'asc' } });
    assert.deepEqual(hourly.map((trend) => trend.avg), [5, 7], 'the 90-hour-old hour is rolled up; the 250-hour-old one is past the 7-day retention');
    assert.deepEqual((await prisma.metricSample.findMany({ where: { itemId: item.id }, orderBy: { observedAt: 'asc' } })).map((sample) => sample.value), [5, 7], 'raw past the 7-day retention is gone');
    const after = await prisma.metricItem.findUniqueOrThrow({ where: { id: item.id } });
    assert.equal(after.rolledUpUntil!.toISOString(), '2026-12-12T12:00:00.000Z');

    // An item never rolled up starts at max(oldest raw sample, now − retention), in chunks of at most 24 h.
    const fresh = await prisma.metricItem.create({ data: { deviceId: otherDeviceId, key: 'sys.uptime2', name: 'Uptime 2', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', unit: 's', retentionDays: 7 } });
    await prisma.metricSample.createMany({ data: [
      { itemId: fresh.id, instance: '', observedAt: hoursAgo(200), value: 9, outcome: 'OK' },
      { itemId: fresh.id, instance: '', observedAt: hoursAgo(150), value: 11, outcome: 'OK' },
    ] });
    const first = await pruneMetricHistory(prisma, now);
    const freshHours = await prisma.metricTrend.findMany({ where: { itemId: fresh.id, period: 'HOUR' } });
    assert.deepEqual(freshHours.map((trend) => trend.avg), [11], 'the 150-hour-old hour (inside 7 d, beyond the 72 h lookback) is rolled up; the 200-hour-old one is past retention');
    assert.equal(await prisma.metricTrend.count({ where: { itemId: fresh.id, period: 'DAY' } }), 1);
    assert.ok(first.trends.chunks >= 7 && first.trends.chunks <= 8, `~168 h in chunks of 24 h, got ${first.trends.chunks}`);
    assert.deepEqual((await prisma.metricSample.findMany({ where: { itemId: fresh.id } })).map((sample) => sample.value), [11], 'only raw past the 7-day retention went');
    // A steady-state pass only re-aggregates the 72 h lookback: 3 chunks.
    assert.equal((await rollupMetricTrends(prisma, now)).chunks, 3);
  });

  it('a later chunk never aggregates samples older than the item retention, and a held rollup lock skips the pass', async () => {
    const now = new Date('2026-12-12T12:30:00Z');
    const hoursAgo = (hours: number) => new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000 - hours * 3_600_000 + 60_000);
    // B (7-day retention, 160 h of raw) makes the pass start ~160 h back; A keeps 1 day. After the first chunk A has a
    // watermark (136 h back), so without the per-chunk clamp the chunk covering 112–88 h would aggregate A's 100-hour-old row.
    const [itemA, itemB] = await Promise.all([
      prisma.metricItem.create({ data: { deviceId: otherDeviceId, key: 'clamp.short', name: 'Short retention', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', unit: 's', retentionDays: 1 } }),
      prisma.metricItem.create({ data: { deviceId: otherDeviceId, key: 'clamp.long', name: 'Long retention', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', unit: 's', retentionDays: 7 } }),
    ]);
    await prisma.metricSample.createMany({ data: [
      { itemId: itemB.id, instance: '', observedAt: hoursAgo(160), value: 3, outcome: 'OK' },
      { itemId: itemA.id, instance: '', observedAt: hoursAgo(100), value: 1, outcome: 'OK' },
      { itemId: itemA.id, instance: '', observedAt: hoursAgo(20), value: 2, outcome: 'OK' },
    ] });
    const result = await rollupMetricTrends(prisma, now);
    assert.ok(result.chunks >= 7, `the pass starts at B's 160-hour-old sample, got ${result.chunks} chunks`);
    assert.equal(result.locked, false);
    const trendsOf = (itemId: string, period: 'HOUR' | 'DAY') => prisma.metricTrend.findMany({ where: { itemId, period }, orderBy: { bucketStart: 'asc' } });
    assert.deepEqual((await trendsOf(itemA.id, 'HOUR')).map((trend) => trend.avg), [2], 'the 100-hour-old row is past the 1-day retention in every chunk');
    assert.deepEqual((await trendsOf(itemA.id, 'DAY')).map((trend) => trend.avg), [2]);
    assert.deepEqual((await trendsOf(itemB.id, 'HOUR')).map((trend) => trend.avg), [3]);

    // Another runner holds the rollup lock: this pass leaves the work to it and moves no watermark.
    const before = await prisma.metricItem.findUniqueOrThrow({ where: { id: itemA.id } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(830129041::bigint)`;
      const skipped = await rollupMetricTrends(prisma, new Date(now.getTime() + 3_600_000));
      assert.deepEqual(skipped, { hourly: 0, daily: 0, chunks: 0, locked: true });
    }, { timeout: 30_000 });
    assert.equal((await prisma.metricItem.findUniqueOrThrow({ where: { id: itemA.id } })).rolledUpUntil!.getTime(), before.rolledUpUntil!.getTime());
    // Released: the next pass runs.
    assert.equal((await rollupMetricTrends(prisma, new Date(now.getTime() + 3_600_000))).locked, false);
  });
});
