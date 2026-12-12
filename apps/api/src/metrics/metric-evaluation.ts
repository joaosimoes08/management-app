import { Prisma, PrismaClient } from '@simoes/database';
import { AlertSeverityDto, UpsertOperationalAlert } from '../operations/dto';
import { compare, MetricRuleFunction, MetricRuleOperator } from './metric-definitions';

/**
 * Metrics templates MVP: evaluates every enabled device alert rule against the collected samples and feeds the result
 * into the existing OperationalAlert pipeline (source SNMP_METRIC) through OperationsService.reconcileSource, so dedup,
 * acknowledge/snooze/resolve, alert policies and e-mail/Teams delivery are the existing ones.
 *
 * - One alert per rule and instance: dedupKey metric:rule:<ruleId> (+ :<ifIndex> for interface items). A no-data
 *   condition and a threshold problem share the key; only the title says which.
 * - PROBLEM opens when the problem condition holds. It recovers only when the recovery condition holds (or, without a
 *   recovery condition, when the problem condition stops holding), so a value between the two keeps the alert open.
 * - NO_DATA when the rule has noDataMinutes and no good sample arrived for that long. A missing value without a
 *   no-data rule keeps the previous state (no flapping on a single failed read).
 * - ignoreAdminDown: an interface an operator shut down (ifAdminStatus down) is always OK.
 */
export const METRIC_ALERT_SOURCE = 'SNMP_METRIC';
export const METRIC_ALERT_INTERVAL_MS = 60_000;
export const METRIC_ALERT_LIMIT = 500;

export type RuleState = 'OK' | 'PROBLEM' | 'NO_DATA';
export type EvaluableRule = {
  function: MetricRuleFunction; windowMinutes: number;
  operator: MetricRuleOperator | null; threshold: number | null;
  recoveryOperator: MetricRuleOperator | null; recoveryThreshold: number | null;
  noDataMinutes: number | null; ignoreAdminDown: boolean;
};
export type EvaluationInput = {
  /** The function's value (last / avg / min / max over the window), null when there is no usable sample. */
  value: number | null;
  /** Last good sample, or when collection started (item creation) if there never was one. */
  lastOkAt: Date | null;
  since: Date;
  adminUp: boolean | null;
};

export function evaluateRule(rule: EvaluableRule, input: EvaluationInput, previous: RuleState | undefined, now: Date): RuleState {
  if (rule.ignoreAdminDown && input.adminUp === false) return 'OK';
  if (rule.noDataMinutes != null) {
    const reference = input.lastOkAt ?? input.since;
    if (now.getTime() - reference.getTime() >= rule.noDataMinutes * 60_000) return 'NO_DATA';
  }
  if (rule.operator == null || rule.threshold == null) return 'OK';
  if (input.value === null) return previous === 'PROBLEM' ? 'PROBLEM' : 'OK';
  const problem = compare(rule.operator, input.value, rule.threshold);
  if (previous === 'PROBLEM') {
    if (rule.recoveryOperator != null && rule.recoveryThreshold != null) return compare(rule.recoveryOperator, input.value, rule.recoveryThreshold) ? 'OK' : 'PROBLEM';
    return problem ? 'PROBLEM' : 'OK';
  }
  return problem ? 'PROBLEM' : 'OK';
}

export const metricAlertKey = (ruleId: string, instance: string) => instance ? `metric:rule:${ruleId}:${instance}` : `metric:rule:${ruleId}`;

const OPERATOR_TEXT: Record<MetricRuleOperator, string> = { GT: '>', GE: '≥', LT: '<', LE: '≤', EQ: '=', NE: '≠' };
const FUNCTION_TEXT: Record<MetricRuleFunction, string> = { LAST: 'último valor', AVG: 'média', MIN: 'mínimo', MAX: 'máximo' };
export function formatValue(value: number, unit: string) {
  const rounded = Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
  return unit ? `${rounded} ${unit}` : String(rounded);
}

export type RuleRow = EvaluableRule & {
  id: string; deviceId: string; itemId: string; key: string; name: string; severity: string;
  device: { name: string; siteId: string | null };
  item: { name: string; unit: string; intervalMinutes: number; perInterface: boolean; createdAt: Date; lastPolledAt: Date | null };
};
export type InstanceRow = { itemId: string; instance: string; label: string | null; adminUp: boolean | null; lastObservedAt: Date; lastValue: number | null; lastOkAt: Date | null };
export type WindowAggregate = { ruleId: string; instance: string; min: number | null; avg: number | null; max: number | null };
export type Evaluation = { rule: RuleRow; instance: string; label: string | null; value: number | null; state: RuleState };

/** A LAST value is usable while it is at most two poll intervals (plus a minute) old, like health freshness. */
export function lastValueFresh(lastOkAt: Date | null, intervalMinutes: number, now: Date) {
  return lastOkAt != null && now.getTime() - lastOkAt.getTime() <= (intervalMinutes * 2 + 1) * 60_000;
}

/**
 * An interface instance the latest poll no longer read (interface removed or beyond the per-item cap) is skipped, not
 * reported as no-data: the item was polled after the instance was last seen.
 */
export function instanceGone(item: RuleRow['item'], instance: InstanceRow) {
  return item.perInterface && item.lastPolledAt != null && item.lastPolledAt.getTime() - instance.lastObservedAt.getTime() > 60_000;
}

/** Evaluates rules (pure) given their item instances and window aggregates. */
export function planMetricEvaluations(rules: RuleRow[], instances: InstanceRow[], aggregates: WindowAggregate[], previous: Map<string, RuleState>, now: Date): Evaluation[] {
  const byItem = new Map<string, InstanceRow[]>();
  for (const row of instances) byItem.set(row.itemId, [...(byItem.get(row.itemId) ?? []), row]);
  const aggregate = new Map(aggregates.map((row) => [`${row.ruleId}|${row.instance}`, row]));
  const out: Evaluation[] = [];
  for (const rule of rules) {
    let rows = (byItem.get(rule.itemId) ?? []).filter((row) => !instanceGone(rule.item, row));
    // A scalar item that never answered still has one (virtual) instance, so a no-data rule can fire for it.
    if (!rule.item.perInterface && !rows.length) rows = [{ itemId: rule.itemId, instance: '', label: null, adminUp: null, lastObservedAt: rule.item.createdAt, lastValue: null, lastOkAt: null }];
    for (const row of rows) {
      let value: number | null;
      if (rule.function === 'LAST') value = lastValueFresh(row.lastOkAt, rule.item.intervalMinutes, now) ? row.lastValue : null;
      else {
        const found = aggregate.get(`${rule.id}|${row.instance}`);
        value = found ? (rule.function === 'AVG' ? found.avg : rule.function === 'MIN' ? found.min : found.max) : null;
      }
      const prior = previous.get(`${rule.id}|${row.instance}`);
      const state = evaluateRule(rule, { value, lastOkAt: row.lastOkAt, since: rule.item.createdAt, adminUp: row.adminUp }, prior, now);
      out.push({ rule, instance: row.instance, label: row.label, value, state });
    }
  }
  return out;
}

export function alertCandidate(evaluation: Evaluation): UpsertOperationalAlert {
  const { rule, instance, label, value, state } = evaluation;
  const where = instance ? ` (${label || `ifIndex ${instance}`})` : '';
  const title = state === 'NO_DATA' ? `Sem dados: ${rule.name}${where}` : `${rule.name}${where}`;
  const detail = state === 'NO_DATA'
    ? `${rule.device.name}: sem valores válidos de "${rule.item.name}" há mais de ${rule.noDataMinutes} min.`
    : `${rule.device.name}: ${FUNCTION_TEXT[rule.function]}${rule.function === 'LAST' ? '' : ` em ${rule.windowMinutes} min`} de "${rule.item.name}" = ${value === null ? '—' : formatValue(value, rule.item.unit)} (limite ${OPERATOR_TEXT[rule.operator!]} ${formatValue(rule.threshold!, rule.item.unit)}).`;
  return {
    dedupKey: metricAlertKey(rule.id, instance), source: METRIC_ALERT_SOURCE, severity: rule.severity as AlertSeverityDto,
    siteId: rule.device.siteId, entityType: 'Device', entityId: rule.deviceId, title, detail,
    actionHref: `/snmp?deviceId=${rule.deviceId}&tab=metrics`,
  };
}

const SEVERITY_ORDER: Record<string, number> = { CRITICAL: 0, HIGH: 1, WARNING: 2, INFO: 3 };

/** Loads rules, instances, windows and the last persisted states; evaluates; stores changed states; returns alert candidates. */
export async function collectMetricAlerts(prisma: PrismaClient, now = new Date()) {
  const rules = await prisma.metricAlertRule.findMany({
    where: { enabled: true, archivedAt: null, item: { enabled: true, archivedAt: null }, device: { status: { not: 'RETIRED' }, snmpConfig: { enabled: true } } },
    select: {
      id: true, deviceId: true, itemId: true, key: true, name: true, severity: true, function: true, windowMinutes: true, operator: true, threshold: true,
      recoveryOperator: true, recoveryThreshold: true, noDataMinutes: true, ignoreAdminDown: true,
      device: { select: { name: true, siteId: true } },
      item: { select: { name: true, unit: true, intervalMinutes: true, perInterface: true, createdAt: true, lastPolledAt: true } },
    },
  }) as RuleRow[];
  if (!rules.length) return { candidates: [], stillActiveKeys: [], evaluated: 0, changed: 0 };
  const itemIds = [...new Set(rules.map((rule) => rule.itemId))];
  const windowed = rules.filter((rule) => rule.function !== 'LAST' && rule.windowMinutes > 0);
  const [instances, aggregates, states] = await Promise.all([
    prisma.metricItemInstance.findMany({ where: { itemId: { in: itemIds } }, select: { itemId: true, instance: true, label: true, adminUp: true, lastObservedAt: true, lastValue: true, lastOkAt: true } }),
    windowed.length ? prisma.$queryRaw<WindowAggregate[]>(Prisma.sql`
      SELECT r.rule_id::text AS "ruleId", s."instance", min(s."value") AS "min", avg(s."value") AS "avg", max(s."value") AS "max"
      FROM unnest(${windowed.map((rule) => rule.id)}::uuid[], ${windowed.map((rule) => rule.itemId)}::uuid[], ${windowed.map((rule) => rule.windowMinutes)}::int[]) AS r(rule_id, item_id, window_minutes)
      JOIN "MetricSample" s ON s."itemId" = r.item_id AND s."observedAt" >= ${now}::timestamp - make_interval(mins => r.window_minutes) AND s."outcome" = 'OK' AND s."value" IS NOT NULL
      GROUP BY r.rule_id, s."instance"`) : Promise.resolve([] as WindowAggregate[]),
    prisma.metricRuleState.findMany({ where: { ruleId: { in: rules.map((rule) => rule.id) } }, select: { ruleId: true, instance: true, state: true } }),
  ]);
  const previous = new Map(states.map((row) => [`${row.ruleId}|${row.instance}`, row.state as RuleState]));
  const evaluations = planMetricEvaluations(rules, instances, aggregates.map((row) => ({ ...row, min: num(row.min), avg: num(row.avg), max: num(row.max) })), previous, now);
  const changed = evaluations.filter((evaluation) => previous.get(`${evaluation.rule.id}|${evaluation.instance}`) !== evaluation.state);
  // State rows only change on a transition (since = when it started), so a steady fleet writes nothing.
  for (let i = 0; i < changed.length; i += 200) {
    await prisma.$transaction(changed.slice(i, i + 200).map((evaluation) => prisma.metricRuleState.upsert({
      where: { ruleId_instance: { ruleId: evaluation.rule.id, instance: evaluation.instance } },
      create: { ruleId: evaluation.rule.id, instance: evaluation.instance, state: evaluation.state, since: now, lastValue: evaluation.value, lastEvaluatedAt: now },
      update: { state: evaluation.state, since: now, lastValue: evaluation.value, lastEvaluatedAt: now },
    })));
  }
  const active = evaluations.filter((evaluation) => evaluation.state !== 'OK')
    .sort((a, b) => (SEVERITY_ORDER[a.rule.severity] ?? 9) - (SEVERITY_ORDER[b.rule.severity] ?? 9));
  const candidates = active.slice(0, METRIC_ALERT_LIMIT).map(alertCandidate);
  const stillActiveKeys = active.slice(METRIC_ALERT_LIMIT).map((evaluation) => metricAlertKey(evaluation.rule.id, evaluation.instance));
  return { candidates, stillActiveKeys, evaluated: evaluations.length, changed: changed.length };
}

const num = (value: unknown) => value === null || value === undefined ? null : Number(value);
