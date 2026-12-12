import { ITEM_OVERRIDE_FIELDS, LinkOverrides, METRIC_LIMITS, MetricRuleFunction, MetricRuleOperator, MetricSeverity, MetricValueType, RULE_OVERRIDE_FIELDS, TemplateDefinition } from './metric-definitions';

/**
 * Template definition + a device link's overrides → the concrete items and rules stored for that device, and the
 * per-device diff shown before propagating a new template version. Pure: no database access.
 */

export type MaterializedItem = { key: string; name: string; oid: string; perInterface: boolean; valueType: MetricValueType; scale: number; unit: string; intervalMinutes: number; retentionDays: number; enabled: boolean };
export type MaterializedRule = {
  key: string; name: string; itemKey: string; function: MetricRuleFunction; windowMinutes: number;
  operator: MetricRuleOperator | null; threshold: number | null; recoveryOperator: MetricRuleOperator | null; recoveryThreshold: number | null;
  noDataMinutes: number | null; severity: MetricSeverity; ignoreAdminDown: boolean; enabled: boolean;
};
export type Materialized = { items: MaterializedItem[]; rules: MaterializedRule[] };

export const ITEM_FIELDS = ['name', 'oid', 'perInterface', 'valueType', 'scale', 'unit', 'intervalMinutes', 'retentionDays', 'enabled'] as const;
export const RULE_FIELDS = ['name', 'itemKey', 'function', 'windowMinutes', 'operator', 'threshold', 'recoveryOperator', 'recoveryThreshold', 'noDataMinutes', 'severity', 'ignoreAdminDown', 'enabled'] as const;

export function materialize(definition: TemplateDefinition, overrides: LinkOverrides = {}): Materialized {
  const items = definition.items.map((item): MaterializedItem => {
    const base: MaterializedItem = {
      key: item.key, name: item.name, oid: item.oid, perInterface: item.perInterface ?? false, valueType: item.valueType, scale: item.scale ?? 1, unit: item.unit,
      intervalMinutes: item.intervalMinutes, retentionDays: item.retentionDays ?? METRIC_LIMITS.retentionDaysDefault, enabled: item.enabled ?? true,
    };
    return applyOverride(base, overrides.items?.[item.key], ITEM_OVERRIDE_FIELDS);
  });
  const rules = definition.rules.map((rule): MaterializedRule => {
    const base: MaterializedRule = {
      key: rule.key, name: rule.name, itemKey: rule.itemKey, function: rule.function, windowMinutes: rule.function === 'LAST' ? 0 : rule.windowMinutes ?? 0,
      operator: rule.operator ?? null, threshold: rule.threshold ?? null, recoveryOperator: rule.recoveryOperator ?? null, recoveryThreshold: rule.recoveryThreshold ?? null,
      noDataMinutes: rule.noDataMinutes ?? null, severity: rule.severity, ignoreAdminDown: rule.ignoreAdminDown ?? false, enabled: rule.enabled ?? true,
    };
    return applyOverride(base, overrides.rules?.[rule.key], RULE_OVERRIDE_FIELDS);
  });
  return { items, rules };
}

function applyOverride<T extends object>(base: T, override: object | undefined, fields: readonly string[]): T {
  if (!override) return base;
  const result = { ...base } as Record<string, unknown>;
  for (const field of fields) if (field in override && (override as Record<string, unknown>)[field] !== undefined) result[field] = (override as Record<string, unknown>)[field];
  return result as T;
}

/** Overrides that still point at an item/rule of the definition; the rest is dropped (and reported) on propagation. */
export function pruneOverrides(overrides: LinkOverrides, definition: TemplateDefinition) {
  const itemKeys = new Set(definition.items.map((item) => item.key));
  const ruleKeys = new Set(definition.rules.map((rule) => rule.key));
  const kept: LinkOverrides = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(overrides.items ?? {})) if (itemKeys.has(key)) (kept.items ??= {})[key] = value; else dropped.push(`items.${key}`);
  for (const [key, value] of Object.entries(overrides.rules ?? {})) if (ruleKeys.has(key)) (kept.rules ??= {})[key] = value; else dropped.push(`rules.${key}`);
  return { kept, dropped };
}

/** Paths of every overridden field, e.g. rules.cpu.idle_low.threshold. */
export function overriddenPaths(overrides: LinkOverrides) {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(overrides.items ?? {})) for (const field of Object.keys(value ?? {})) paths.push(`items.${key}.${field}`);
  for (const [key, value] of Object.entries(overrides.rules ?? {})) for (const field of Object.keys(value ?? {})) paths.push(`rules.${key}.${field}`);
  return paths;
}

export type FieldChange = { field: string; from: unknown; to: unknown };
export type EntryChange = { kind: 'ITEM' | 'RULE'; key: string; name: string; change: 'ADDED' | 'REMOVED' | 'CHANGED'; fields: FieldChange[] };
export type DevicePreview = {
  changes: EntryChange[];
  /** Overridden fields whose template value changed: the device keeps its own value. */
  preservedOverrides: Array<{ path: string; deviceValue: unknown; templateFrom: unknown; templateTo: unknown }>;
  /** Overrides on items/rules the new version no longer has; they are removed on propagation. */
  droppedOverrides: string[];
};

/** What propagating `next` changes on one device currently at `current`, overrides applied on both sides. */
export function previewDevice(current: TemplateDefinition, next: TemplateDefinition, overrides: LinkOverrides): DevicePreview {
  const before = materialize(current, overrides);
  const { kept, dropped } = pruneOverrides(overrides, next);
  const after = materialize(next, kept);
  const changes = [
    ...diffEntries('ITEM', before.items, after.items, ITEM_FIELDS),
    ...diffEntries('RULE', before.rules, after.rules, RULE_FIELDS),
  ];
  const preservedOverrides: DevicePreview['preservedOverrides'] = [];
  const raw = { before: materialize(current), after: materialize(next) };
  for (const [kind, list] of [['items', 'items'], ['rules', 'rules']] as const) {
    for (const [key, value] of Object.entries(kept[list] ?? {})) {
      const from = (raw.before[list] as Array<Record<string, unknown>>).find((entry) => entry.key === key);
      const to = (raw.after[list] as Array<Record<string, unknown>>).find((entry) => entry.key === key);
      for (const [field, deviceValue] of Object.entries(value ?? {})) {
        if (!to || (from && same(from[field], to[field]))) continue;
        preservedOverrides.push({ path: `${kind}.${key}.${field}`, deviceValue, templateFrom: from?.[field] ?? null, templateTo: to[field] });
      }
    }
  }
  return { changes, preservedOverrides, droppedOverrides: dropped };
}

function diffEntries<T extends { key: string; name: string }>(kind: 'ITEM' | 'RULE', before: T[], after: T[], fields: readonly string[]): EntryChange[] {
  const out: EntryChange[] = [];
  const old = new Map(before.map((entry) => [entry.key, entry]));
  const next = new Map(after.map((entry) => [entry.key, entry]));
  for (const entry of after) {
    const previous = old.get(entry.key);
    if (!previous) { out.push({ kind, key: entry.key, name: entry.name, change: 'ADDED', fields: [] }); continue; }
    const changed = fields.filter((field) => !same((previous as Record<string, unknown>)[field], (entry as Record<string, unknown>)[field]))
      .map((field) => ({ field, from: (previous as Record<string, unknown>)[field] ?? null, to: (entry as Record<string, unknown>)[field] ?? null }));
    if (changed.length) out.push({ kind, key: entry.key, name: entry.name, change: 'CHANGED', fields: changed });
  }
  for (const entry of before) if (!next.has(entry.key)) out.push({ kind, key: entry.key, name: entry.name, change: 'REMOVED', fields: [] });
  return out;
}

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/** Stable comparison of two definitions (key order independent), so re-seeding an unchanged built-in adds no version. */
export function sameDefinition(a: unknown, b: unknown) { return canonical(a) === canonical(b); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}
