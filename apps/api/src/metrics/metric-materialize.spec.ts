import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { TemplateDefinition } from './metric-definitions';
import { materialize, previewDevice, pruneOverrides, sameDefinition } from './metric-materialize';

const v1: TemplateDefinition = {
  items: [
    { key: 'cpu.idle', name: 'CPU idle', oid: '1.3.6.1.4.1.2021.11.11.0', valueType: 'GAUGE', unit: '%', intervalMinutes: 5 },
    { key: 'mem.free', name: 'Memory free', oid: '1.3.6.1.4.1.2021.4.6.0', valueType: 'GAUGE', unit: 'B', intervalMinutes: 5, scale: 1024 },
  ],
  rules: [
    { key: 'cpu.low', name: 'CPU idle low', itemKey: 'cpu.idle', function: 'AVG', windowMinutes: 15, operator: 'LT', threshold: 10, recoveryOperator: 'GT', recoveryThreshold: 20, severity: 'HIGH' },
    { key: 'mem.low', name: 'Memory low', itemKey: 'mem.free', function: 'LAST', operator: 'LT', threshold: 1000, severity: 'WARNING' },
  ],
};

test('materialize fills defaults and applies only overridable fields', () => {
  const result = materialize(v1, { rules: { 'cpu.low': { threshold: 5, severity: 'CRITICAL' } }, items: { 'cpu.idle': { intervalMinutes: 15 } } });
  const cpu = result.items.find((item) => item.key === 'cpu.idle')!;
  assert.equal(cpu.intervalMinutes, 15);
  assert.equal(cpu.retentionDays, 7);
  assert.equal(cpu.scale, 1);
  assert.equal(cpu.enabled, true);
  const rule = result.rules.find((entry) => entry.key === 'cpu.low')!;
  assert.equal(rule.threshold, 5);
  assert.equal(rule.severity, 'CRITICAL');
  assert.equal(result.rules.find((entry) => entry.key === 'mem.low')!.windowMinutes, 0, 'LAST has no window');
});

test('preview: per-device diff keeps overridden values and reports them', () => {
  const v2: TemplateDefinition = structuredClone(v1);
  v2.rules[0].threshold = 8; // overridden on the device → preserved
  v2.rules[0].severity = 'CRITICAL'; // not overridden → changes
  v2.items.push({ key: 'load1', name: 'Load 1', oid: '1.3.6.1.4.1.2021.10.1.5.1', valueType: 'GAUGE', unit: 'load', intervalMinutes: 5, scale: 0.01 });
  v2.items = v2.items.filter((item) => item.key !== 'mem.free');
  v2.rules = v2.rules.filter((rule) => rule.key !== 'mem.low');
  const overrides = { rules: { 'cpu.low': { threshold: 5 }, 'mem.low': { threshold: 500 } } };
  const preview = previewDevice(v1, v2, overrides);
  const changes = preview.changes.map((change) => `${change.kind}:${change.key}:${change.change}:${change.fields.map((field) => field.field).join('|')}`);
  assert.deepEqual(changes.sort(), ['ITEM:load1:ADDED:', 'ITEM:mem.free:REMOVED:', 'RULE:cpu.low:CHANGED:severity', 'RULE:mem.low:REMOVED:'].sort());
  assert.deepEqual(preview.preservedOverrides, [{ path: 'rules.cpu.low.threshold', deviceValue: 5, templateFrom: 10, templateTo: 8 }]);
  assert.deepEqual(preview.droppedOverrides, ['rules.mem.low']);
});

test('preview of the same version is empty', () => {
  const preview = previewDevice(v1, v1, { items: { 'cpu.idle': { enabled: false } } });
  assert.deepEqual(preview, { changes: [], preservedOverrides: [], droppedOverrides: [] });
});

test('pruneOverrides drops overrides of removed keys', () => {
  const { kept, dropped } = pruneOverrides({ items: { gone: { enabled: false }, 'cpu.idle': { enabled: false } } }, v1);
  assert.deepEqual(kept, { items: { 'cpu.idle': { enabled: false } } });
  assert.deepEqual(dropped, ['items.gone']);
});

test('sameDefinition ignores key order', () => {
  assert.equal(sameDefinition({ a: 1, b: [{ c: 2, d: 3 }] }, { b: [{ d: 3, c: 2 }], a: 1 }), true);
  assert.equal(sameDefinition(v1, { ...v1, rules: [] }), false);
});
