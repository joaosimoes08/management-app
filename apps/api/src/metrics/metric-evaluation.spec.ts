import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { alertCandidate, EvaluableRule, evaluateRule, instanceGone, metricAlertKey, planMetricEvaluations, RuleRow } from './metric-evaluation';

const now = new Date('2026-12-12T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const rule = (overrides: Partial<EvaluableRule> = {}): EvaluableRule => ({ function: 'AVG', windowMinutes: 15, operator: 'GT', threshold: 90, recoveryOperator: 'LT', recoveryThreshold: 80, noDataMinutes: null, ignoreAdminDown: false, ...overrides });
const input = (value: number | null, extra: Partial<{ lastOkAt: Date | null; adminUp: boolean | null }> = {}) => ({ value, lastOkAt: minutesAgo(1), since: minutesAgo(600), adminUp: null, ...extra });

test('problem opens above the threshold, holds between thresholds, recovers below the recovery threshold', () => {
  assert.equal(evaluateRule(rule(), input(95), undefined, now), 'PROBLEM');
  assert.equal(evaluateRule(rule(), input(85), 'PROBLEM', now), 'PROBLEM', 'hysteresis: 85 is not below 80');
  assert.equal(evaluateRule(rule(), input(85), 'OK', now), 'OK', 'and does not open either');
  assert.equal(evaluateRule(rule(), input(79), 'PROBLEM', now), 'OK');
});

test('without a recovery condition, recovery is the problem condition turning false', () => {
  const plain = rule({ recoveryOperator: null, recoveryThreshold: null });
  assert.equal(evaluateRule(plain, input(91), 'PROBLEM', now), 'PROBLEM');
  assert.equal(evaluateRule(plain, input(90), 'PROBLEM', now), 'OK');
});

test('no data: fires after noDataMinutes without a good sample; a missing value alone keeps the state', () => {
  const nodata = rule({ noDataMinutes: 30 });
  assert.equal(evaluateRule(nodata, input(null, { lastOkAt: minutesAgo(31) }), 'OK', now), 'NO_DATA');
  assert.equal(evaluateRule(nodata, input(null, { lastOkAt: minutesAgo(10) }), 'PROBLEM', now), 'PROBLEM');
  assert.equal(evaluateRule(nodata, input(null, { lastOkAt: minutesAgo(10) }), 'OK', now), 'OK');
  assert.equal(evaluateRule(nodata, input(50, { lastOkAt: minutesAgo(1) }), 'NO_DATA', now), 'OK', 'data back + healthy value → recovers');
  // Never polled: measured from when collection started.
  assert.equal(evaluateRule(nodata, { value: null, lastOkAt: null, since: minutesAgo(45), adminUp: null }, undefined, now), 'NO_DATA');
  assert.equal(evaluateRule(nodata, { value: null, lastOkAt: null, since: minutesAgo(5), adminUp: null }, undefined, now), 'OK');
});

test('ignoreAdminDown keeps an administratively down interface OK', () => {
  const link = rule({ function: 'LAST', windowMinutes: 0, operator: 'NE', threshold: 1, recoveryOperator: 'EQ', recoveryThreshold: 1, ignoreAdminDown: true });
  assert.equal(evaluateRule(link, input(2, { adminUp: true }), undefined, now), 'PROBLEM');
  assert.equal(evaluateRule(link, input(2, { adminUp: false }), 'PROBLEM', now), 'OK');
});

const row = (overrides: Partial<RuleRow> = {}): RuleRow => ({
  ...rule(), id: 'r1', deviceId: 'd1', itemId: 'i1', key: 'cpu.high', name: 'CPU high', severity: 'HIGH',
  device: { name: 'core-1', siteId: 's1' }, item: { name: 'CPU', unit: '%', intervalMinutes: 5, perInterface: false, createdAt: minutesAgo(600), lastPolledAt: minutesAgo(1) }, ...overrides,
});

test('plan: AVG uses the window aggregate, LAST uses a fresh latest value only', () => {
  const instances = [{ itemId: 'i1', instance: '', label: null, adminUp: null, lastObservedAt: minutesAgo(1), lastValue: 99, lastOkAt: minutesAgo(1) }];
  const avg = planMetricEvaluations([row()], instances, [{ ruleId: 'r1', instance: '', min: 70, avg: 75, max: 99 }], new Map(), now);
  assert.equal(avg[0].state, 'OK');
  assert.equal(avg[0].value, 75);
  const max = planMetricEvaluations([row({ function: 'MAX' })], instances, [{ ruleId: 'r1', instance: '', min: 70, avg: 75, max: 99 }], new Map(), now);
  assert.equal(max[0].state, 'PROBLEM');
  const last = planMetricEvaluations([row({ function: 'LAST', windowMinutes: 0 })], instances, [], new Map(), now);
  assert.equal(last[0].state, 'PROBLEM');
  const stale = planMetricEvaluations([row({ function: 'LAST', windowMinutes: 0 })], [{ ...instances[0], lastOkAt: minutesAgo(20) }], [], new Map(), now);
  assert.equal(stale[0].value, null, 'older than 2 intervals + 1 min is not a LAST value');
});

test('plan: a scalar item that never answered gets a virtual instance; vanished interfaces are skipped', () => {
  const never = planMetricEvaluations([row({ noDataMinutes: 30 })], [], [], new Map(), now);
  assert.equal(never.length, 1);
  assert.equal(never[0].state, 'NO_DATA');
  const ifItem = { ...row().item, perInterface: true, lastPolledAt: minutesAgo(1) };
  assert.equal(instanceGone(ifItem, { itemId: 'i1', instance: '3', label: 'Gi0/3', adminUp: true, lastObservedAt: minutesAgo(30), lastValue: 1, lastOkAt: minutesAgo(30) }), true);
  assert.equal(instanceGone(ifItem, { itemId: 'i1', instance: '2', label: 'Gi0/2', adminUp: true, lastObservedAt: minutesAgo(1), lastValue: 1, lastOkAt: minutesAgo(1) }), false);
});

test('alert candidate: one dedup key per rule and instance, existing alert shape', () => {
  assert.equal(metricAlertKey('r1', ''), 'metric:rule:r1');
  assert.equal(metricAlertKey('r1', '7'), 'metric:rule:r1:7');
  const candidate = alertCandidate({ rule: row({ item: { ...row().item, perInterface: true } }), instance: '7', label: 'Gi1/0/7', value: 95.123, state: 'PROBLEM' });
  assert.equal(candidate.dedupKey, 'metric:rule:r1:7');
  assert.equal(candidate.source, 'SNMP_METRIC');
  assert.equal(candidate.severity, 'HIGH');
  assert.equal(candidate.entityType, 'Device');
  assert.equal(candidate.entityId, 'd1');
  assert.equal(candidate.siteId, 's1');
  assert.equal(candidate.title, 'CPU high (Gi1/0/7)');
  assert.match(candidate.detail, /média em 15 min de "CPU" = 95\.12 % \(limite > 90 %\)/);
  assert.equal(candidate.actionHref, '/snmp?deviceId=d1&tab=metrics');
  const noData = alertCandidate({ rule: row({ noDataMinutes: 30 }), instance: '', label: null, value: null, state: 'NO_DATA' });
  assert.equal(noData.dedupKey, 'metric:rule:r1');
  assert.equal(noData.title, 'Sem dados: CPU high');
});
