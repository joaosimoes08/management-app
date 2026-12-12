import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BUILT_IN_TEMPLATES, conditionsOverlap, TemplateDefinition, validateDefinition, validateOverrides } from './metric-definitions';

const base = (): TemplateDefinition => ({
  items: [{ key: 'cpu.idle', name: 'CPU idle', oid: '1.3.6.1.4.1.2021.11.11.0', valueType: 'GAUGE', unit: '%', intervalMinutes: 5 }],
  rules: [{ key: 'cpu.low', name: 'CPU idle low', itemKey: 'cpu.idle', function: 'AVG', windowMinutes: 15, operator: 'LT', threshold: 10, recoveryOperator: 'GT', recoveryThreshold: 20, severity: 'HIGH' }],
});
const codes = (definition: unknown) => validateDefinition(definition).map((error) => `${error.path}:${error.code}`);

test('the three built-in templates are valid and have stable unique keys', () => {
  assert.deepEqual(BUILT_IN_TEMPLATES.map((template) => template.builtInKey), ['generic-snmp-device', 'linux-host-snmp', 'switch-interfaces-snmp']);
  for (const template of BUILT_IN_TEMPLATES) assert.deepEqual(validateDefinition(template.definition), [], template.builtInKey);
});

test('a valid definition has no errors', () => assert.deepEqual(validateDefinition(base()), []));

test('field errors carry a path and a stable code', () => {
  const definition = base();
  definition.items[0].oid = '1.3.6.x';
  definition.items[0].unit = 'parsecs';
  definition.items[0].intervalMinutes = 7;
  const found = codes(definition);
  assert.ok(found.includes('items[0].oid:OID_INVALID'), found.join());
  assert.ok(found.includes('items[0].unit:UNIT_INVALID'), found.join());
  assert.ok(found.includes('items[0].intervalMinutes:INTERVAL_INVALID'), found.join());
});

test('duplicate keys and rules on unknown items are refused', () => {
  const definition = base();
  definition.items.push({ ...definition.items[0] });
  definition.rules.push({ ...definition.rules[0], key: 'other', itemKey: 'nope' });
  const found = codes(definition);
  assert.ok(found.some((entry) => entry.endsWith(':KEY_DUPLICATE')), found.join());
  assert.ok(found.some((entry) => entry.endsWith(':ITEM_UNKNOWN')), found.join());
});

test('a recovery condition that overlaps the problem condition is refused (no flapping)', () => {
  const definition = base();
  definition.rules[0].recoveryOperator = 'GT';
  definition.rules[0].recoveryThreshold = 5;
  assert.ok(codes(definition).some((entry) => entry.endsWith(':RECOVERY_OVERLAPS_PROBLEM')));
  assert.equal(conditionsOverlap('LT', 10, 'GT', 20), false);
  assert.equal(conditionsOverlap('LT', 10, 'GE', 10), false);
  assert.equal(conditionsOverlap('LT', 10, 'GT', 9), true);
});

test('a rule needs a condition or a no-data window; ignoreAdminDown needs an interface item', () => {
  const definition = base();
  definition.rules[0] = { key: 'empty', name: 'Empty', itemKey: 'cpu.idle', function: 'LAST', severity: 'INFO', ignoreAdminDown: true };
  const found = codes(definition);
  assert.ok(found.some((entry) => entry.endsWith(':CONDITION_REQUIRED')), found.join());
  assert.ok(found.some((entry) => entry.endsWith(':ADMIN_DOWN_NEEDS_INTERFACE_ITEM')), found.join());
});

test('overrides: only listed fields, existing keys, and the merged rule must stay valid', () => {
  const definition = base();
  assert.deepEqual(validateOverrides({ rules: { 'cpu.low': { threshold: 5 } }, items: { 'cpu.idle': { intervalMinutes: 15 } } }, definition), []);
  const errors = validateOverrides({ rules: { 'cpu.low': { threshold: 25 }, ghost: { enabled: false } }, items: { 'cpu.idle': { oid: '1.2.3' } as never } }, definition).map((error) => `${error.path}:${error.code}`);
  assert.ok(errors.includes('rules.ghost:RULE_UNKNOWN'), errors.join());
  assert.ok(errors.includes('items.cpu.idle.oid:FIELD_NOT_OVERRIDABLE'), errors.join());
  assert.ok(errors.some((entry) => entry.startsWith('rules.cpu.low') && entry.endsWith(':RECOVERY_OVERLAPS_PROBLEM')), errors.join());
});
