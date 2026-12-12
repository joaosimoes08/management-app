/**
 * Metrics, alert rules and templates (MVP, spec civernode-metrics-templates): the shapes a template version stores,
 * the limits every item and rule must respect, field-level validation and the three built-in templates.
 * Pure code: no database, so the API, the tests and the seed share one definition of what is valid.
 */

export const METRIC_VALUE_TYPES = ['GAUGE', 'COUNTER'] as const;
export const METRIC_RULE_FUNCTIONS = ['LAST', 'AVG', 'MIN', 'MAX'] as const;
export const METRIC_RULE_OPERATORS = ['GT', 'GE', 'LT', 'LE', 'EQ', 'NE'] as const;
export const METRIC_SEVERITIES = ['CRITICAL', 'HIGH', 'WARNING', 'INFO'] as const;
/** Item polling intervals, in minutes. Items ride on the device's SNMP poll (minimum 5 min), so nothing faster. */
export const METRIC_INTERVALS_MINUTES = [5, 10, 15, 30, 60, 120, 360, 720, 1440] as const;
/** Units an item may declare. "" = dimensionless. */
export const METRIC_UNITS = ['', '%', 's', 'ms', 'B', 'B/s', 'bit/s', 'pps', '/s', 'errors/s', 'count', 'load', '°C', 'W', 'V', 'A', 'rpm', 'state'] as const;

export const METRIC_LIMITS = {
  itemsPerTemplate: 50,
  rulesPerTemplate: 100,
  retentionDaysMin: 1,
  retentionDaysMax: 90,
  retentionDaysDefault: 7,
  windowMinutesMax: 1440,
  noDataMinutesMin: 5,
  noDataMinutesMax: 10080,
  nameMax: 120,
  descriptionMax: 1000,
  /** Interface items: at most this many ifIndex instances per item and poll. */
  instancesPerItem: 128,
  hourlyTrendRetentionDays: 90,
  dailyTrendRetentionDays: 730,
} as const;

export type MetricValueType = typeof METRIC_VALUE_TYPES[number];
export type MetricRuleFunction = typeof METRIC_RULE_FUNCTIONS[number];
export type MetricRuleOperator = typeof METRIC_RULE_OPERATORS[number];
export type MetricSeverity = typeof METRIC_SEVERITIES[number];

export type MetricItemDefinition = {
  key: string;
  name: string;
  oid: string;
  perInterface?: boolean;
  valueType: MetricValueType;
  scale?: number;
  unit: string;
  intervalMinutes: number;
  retentionDays?: number;
  enabled?: boolean;
};

export type MetricRuleDefinition = {
  key: string;
  name: string;
  itemKey: string;
  function: MetricRuleFunction;
  /** Minutes the function looks back over. Ignored (0) for LAST. */
  windowMinutes?: number;
  operator?: MetricRuleOperator | null;
  threshold?: number | null;
  recoveryOperator?: MetricRuleOperator | null;
  recoveryThreshold?: number | null;
  noDataMinutes?: number | null;
  severity: MetricSeverity;
  ignoreAdminDown?: boolean;
  enabled?: boolean;
};

/** Items a built-in template documents but the MVP cannot poll (e.g. text values), so the UI can show them. */
export type UnsupportedItem = { key: string; name: string; oid: string; reason: 'TEXT_VALUE_NOT_SUPPORTED' | 'AGENT_METRIC_PHASE_2' };

export type TemplateDefinition = { items: MetricItemDefinition[]; rules: MetricRuleDefinition[]; unsupportedItems?: UnsupportedItem[] };

/** Device-level overrides, keyed by stable item / rule key. Only these fields can be overridden. */
export type ItemOverride = { enabled?: boolean; intervalMinutes?: number };
export type RuleOverride = { enabled?: boolean; threshold?: number | null; recoveryThreshold?: number | null; severity?: MetricSeverity; windowMinutes?: number; noDataMinutes?: number | null };
export type LinkOverrides = { items?: Record<string, ItemOverride>; rules?: Record<string, RuleOverride> };
export const ITEM_OVERRIDE_FIELDS = ['enabled', 'intervalMinutes'] as const;
export const RULE_OVERRIDE_FIELDS = ['enabled', 'threshold', 'recoveryThreshold', 'severity', 'windowMinutes', 'noDataMinutes'] as const;

export type FieldError = { path: string; code: string; message: string };

const KEY = /^[a-z][a-z0-9_.-]{1,63}$/;
/** Numeric OID: first arc 0-2, at least 6 arcs, at most 128, no leading dot. */
const OID = /^[0-2](\.(0|[1-9]\d{0,9})){5,127}$/;

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown, max: number) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

export function isValidOid(oid: unknown): oid is string { return typeof oid === 'string' && OID.test(oid); }
export function isValidKey(key: unknown): key is string { return typeof key === 'string' && KEY.test(key); }

/**
 * Field-level validation of a whole template definition (acceptance 1). Returns every problem found, with a path the
 * editor can map to its field (items[2].oid, rules[0].threshold). Messages are Portuguese like the rest of the API;
 * the code is the stable value the front end should translate.
 */
export function validateDefinition(definition: unknown): FieldError[] {
  const errors: FieldError[] = [];
  const push = (path: string, code: string, message: string) => errors.push({ path, code, message });
  const value = (definition && typeof definition === 'object' ? definition : {}) as Partial<TemplateDefinition>;
  const items = Array.isArray(value.items) ? value.items : null;
  const rules = Array.isArray(value.rules) ? value.rules : null;
  if (!items) push('items', 'ITEMS_REQUIRED', 'Indica a lista de itens.');
  if (!rules) push('rules', 'RULES_REQUIRED', 'Indica a lista de regras.');
  if (!items || !rules) return errors;
  if (items.length < 1) push('items', 'ITEMS_EMPTY', 'O template precisa de pelo menos um item.');
  if (items.length > METRIC_LIMITS.itemsPerTemplate) push('items', 'ITEMS_TOO_MANY', `No máximo ${METRIC_LIMITS.itemsPerTemplate} itens por template.`);
  if (rules.length > METRIC_LIMITS.rulesPerTemplate) push('rules', 'RULES_TOO_MANY', `No máximo ${METRIC_LIMITS.rulesPerTemplate} regras por template.`);

  const itemKeys = new Map<string, MetricItemDefinition>();
  items.forEach((raw, index) => {
    const item = (raw ?? {}) as MetricItemDefinition; const at = `items[${index}]`;
    if (!isValidKey(item.key)) push(`${at}.key`, 'KEY_INVALID', 'Chave inválida: minúsculas, dígitos, ".", "_" ou "-", 2 a 64 caracteres, começa por letra.');
    else if (itemKeys.has(item.key)) push(`${at}.key`, 'KEY_DUPLICATE', 'Já existe um item com esta chave.');
    else itemKeys.set(item.key, item);
    if (!isText(item.name, METRIC_LIMITS.nameMax)) push(`${at}.name`, 'NAME_INVALID', `Nome obrigatório (até ${METRIC_LIMITS.nameMax} caracteres).`);
    if (!isValidOid(item.oid)) push(`${at}.oid`, 'OID_INVALID', 'OID numérico inválido (ex.: 1.3.6.1.2.1.1.3.0).');
    if (!(METRIC_VALUE_TYPES as readonly string[]).includes(item.valueType)) push(`${at}.valueType`, 'VALUE_TYPE_INVALID', 'Tipo de valor tem de ser GAUGE ou COUNTER.');
    if (typeof item.unit !== 'string' || !(METRIC_UNITS as readonly string[]).includes(item.unit)) push(`${at}.unit`, 'UNIT_INVALID', 'Unidade não suportada.');
    if (!isInt(item.intervalMinutes) || !(METRIC_INTERVALS_MINUTES as readonly number[]).includes(item.intervalMinutes)) push(`${at}.intervalMinutes`, 'INTERVAL_INVALID', `Intervalo tem de ser um de: ${METRIC_INTERVALS_MINUTES.join(', ')} minutos.`);
    if (item.retentionDays !== undefined && (!isInt(item.retentionDays) || item.retentionDays < METRIC_LIMITS.retentionDaysMin || item.retentionDays > METRIC_LIMITS.retentionDaysMax)) push(`${at}.retentionDays`, 'RETENTION_INVALID', `Retenção entre ${METRIC_LIMITS.retentionDaysMin} e ${METRIC_LIMITS.retentionDaysMax} dias.`);
    if (item.scale !== undefined && (!isNum(item.scale) || item.scale === 0)) push(`${at}.scale`, 'SCALE_INVALID', 'Fator de escala tem de ser um número diferente de zero.');
    if (item.perInterface !== undefined && typeof item.perInterface !== 'boolean') push(`${at}.perInterface`, 'BOOLEAN_INVALID', 'Valor tem de ser verdadeiro ou falso.');
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') push(`${at}.enabled`, 'BOOLEAN_INVALID', 'Valor tem de ser verdadeiro ou falso.');
  });

  const ruleKeys = new Set<string>();
  rules.forEach((raw, index) => {
    const rule = (raw ?? {}) as MetricRuleDefinition; const at = `rules[${index}]`;
    if (!isValidKey(rule.key)) push(`${at}.key`, 'KEY_INVALID', 'Chave inválida: minúsculas, dígitos, ".", "_" ou "-", 2 a 64 caracteres, começa por letra.');
    else if (ruleKeys.has(rule.key)) push(`${at}.key`, 'KEY_DUPLICATE', 'Já existe uma regra com esta chave.');
    else ruleKeys.add(rule.key);
    if (!isText(rule.name, METRIC_LIMITS.nameMax)) push(`${at}.name`, 'NAME_INVALID', `Nome obrigatório (até ${METRIC_LIMITS.nameMax} caracteres).`);
    if (!itemKeys.has(rule.itemKey)) push(`${at}.itemKey`, 'ITEM_UNKNOWN', 'A regra tem de apontar para um item deste template.');
    if (!(METRIC_RULE_FUNCTIONS as readonly string[]).includes(rule.function)) push(`${at}.function`, 'FUNCTION_INVALID', 'Função tem de ser LAST, AVG, MIN ou MAX.');
    if (rule.function !== 'LAST' && (!isInt(rule.windowMinutes) || rule.windowMinutes < 1 || rule.windowMinutes > METRIC_LIMITS.windowMinutesMax)) push(`${at}.windowMinutes`, 'WINDOW_INVALID', `Janela entre 1 e ${METRIC_LIMITS.windowMinutesMax} minutos para AVG, MIN e MAX.`);
    if (!(METRIC_SEVERITIES as readonly string[]).includes(rule.severity)) push(`${at}.severity`, 'SEVERITY_INVALID', 'Severidade inválida.');
    const hasOperator = rule.operator !== undefined && rule.operator !== null;
    const hasThreshold = rule.threshold !== undefined && rule.threshold !== null;
    const hasNoData = rule.noDataMinutes !== undefined && rule.noDataMinutes !== null;
    if (hasOperator && !(METRIC_RULE_OPERATORS as readonly string[]).includes(rule.operator as string)) push(`${at}.operator`, 'OPERATOR_INVALID', 'Operador inválido.');
    if (hasThreshold && !isNum(rule.threshold)) push(`${at}.threshold`, 'THRESHOLD_INVALID', 'Limite tem de ser um número.');
    if (hasOperator !== hasThreshold) push(hasOperator ? `${at}.threshold` : `${at}.operator`, 'CONDITION_INCOMPLETE', 'Operador e limite são obrigatórios em conjunto.');
    if (!hasOperator && !hasThreshold && !hasNoData) push(`${at}.operator`, 'CONDITION_REQUIRED', 'Define uma condição de limite, de ausência de dados, ou ambas.');
    if (hasNoData && (!isInt(rule.noDataMinutes) || rule.noDataMinutes! < METRIC_LIMITS.noDataMinutesMin || rule.noDataMinutes! > METRIC_LIMITS.noDataMinutesMax)) push(`${at}.noDataMinutes`, 'NO_DATA_INVALID', `Sem dados entre ${METRIC_LIMITS.noDataMinutesMin} e ${METRIC_LIMITS.noDataMinutesMax} minutos.`);
    const hasRecOp = rule.recoveryOperator !== undefined && rule.recoveryOperator !== null;
    const hasRecTh = rule.recoveryThreshold !== undefined && rule.recoveryThreshold !== null;
    if (hasRecOp !== hasRecTh) push(hasRecOp ? `${at}.recoveryThreshold` : `${at}.recoveryOperator`, 'RECOVERY_INCOMPLETE', 'Operador e limite de recuperação são obrigatórios em conjunto.');
    if (hasRecOp && !(METRIC_RULE_OPERATORS as readonly string[]).includes(rule.recoveryOperator as string)) push(`${at}.recoveryOperator`, 'OPERATOR_INVALID', 'Operador inválido.');
    if (hasRecTh && !isNum(rule.recoveryThreshold)) push(`${at}.recoveryThreshold`, 'THRESHOLD_INVALID', 'Limite tem de ser um número.');
    if (hasRecOp && !hasOperator) push(`${at}.recoveryOperator`, 'RECOVERY_WITHOUT_CONDITION', 'A recuperação só se aplica a uma condição de limite.');
    // A recovery that is true whenever the problem is true would flap: reject when they overlap on a sample.
    if (hasOperator && hasThreshold && hasRecOp && hasRecTh && isNum(rule.threshold) && isNum(rule.recoveryThreshold)
      && conditionsOverlap(rule.operator as MetricRuleOperator, rule.threshold, rule.recoveryOperator as MetricRuleOperator, rule.recoveryThreshold)) {
      push(`${at}.recoveryThreshold`, 'RECOVERY_OVERLAPS_PROBLEM', 'A condição de recuperação não pode ser verdadeira ao mesmo tempo que a condição de problema.');
    }
    if (rule.ignoreAdminDown !== undefined && typeof rule.ignoreAdminDown !== 'boolean') push(`${at}.ignoreAdminDown`, 'BOOLEAN_INVALID', 'Valor tem de ser verdadeiro ou falso.');
    if (rule.ignoreAdminDown && itemKeys.has(rule.itemKey) && !itemKeys.get(rule.itemKey)!.perInterface) push(`${at}.ignoreAdminDown`, 'ADMIN_DOWN_NEEDS_INTERFACE_ITEM', 'Só se aplica a itens por interface.');
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') push(`${at}.enabled`, 'BOOLEAN_INVALID', 'Valor tem de ser verdadeiro ou falso.');
  });
  return errors;
}

export function compare(operator: MetricRuleOperator, value: number, threshold: number) {
  switch (operator) {
    case 'GT': return value > threshold;
    case 'GE': return value >= threshold;
    case 'LT': return value < threshold;
    case 'LE': return value <= threshold;
    case 'EQ': return value === threshold;
    case 'NE': return value !== threshold;
  }
}

/** True when some value satisfies both predicates (checked on the boundary points and just around them). */
export function conditionsOverlap(problemOp: MetricRuleOperator, problem: number, recoveryOp: MetricRuleOperator, recovery: number) {
  const eps = Math.max(1e-9, Math.abs(problem) * 1e-9, Math.abs(recovery) * 1e-9);
  const probes = [problem, recovery, problem - eps, problem + eps, recovery - eps, recovery + eps, (problem + recovery) / 2, Math.min(problem, recovery) - 1, Math.max(problem, recovery) + 1];
  return probes.some((value) => compare(problemOp, value, problem) && compare(recoveryOp, value, recovery));
}

/** Validates a device override against the template's item/rule (keys must exist, fields must be overridable). */
export function validateOverrides(overrides: LinkOverrides, definition: TemplateDefinition): FieldError[] {
  const errors: FieldError[] = [];
  const items = new Map(definition.items.map((item) => [item.key, item]));
  const rules = new Map(definition.rules.map((rule) => [rule.key, rule]));
  for (const [key, value] of Object.entries(overrides.items ?? {})) {
    const at = `items.${key}`;
    if (!items.has(key)) { errors.push({ path: at, code: 'ITEM_UNKNOWN', message: 'Item inexistente neste template.' }); continue; }
    for (const field of Object.keys(value ?? {})) if (!(ITEM_OVERRIDE_FIELDS as readonly string[]).includes(field)) errors.push({ path: `${at}.${field}`, code: 'FIELD_NOT_OVERRIDABLE', message: 'Este campo não pode ser alterado por equipamento.' });
    if (value?.enabled !== undefined && typeof value.enabled !== 'boolean') errors.push({ path: `${at}.enabled`, code: 'BOOLEAN_INVALID', message: 'Valor tem de ser verdadeiro ou falso.' });
    if (value?.intervalMinutes !== undefined && !(METRIC_INTERVALS_MINUTES as readonly number[]).includes(value.intervalMinutes)) errors.push({ path: `${at}.intervalMinutes`, code: 'INTERVAL_INVALID', message: `Intervalo tem de ser um de: ${METRIC_INTERVALS_MINUTES.join(', ')} minutos.` });
  }
  for (const [key, value] of Object.entries(overrides.rules ?? {})) {
    const at = `rules.${key}`;
    const base = rules.get(key);
    if (!base) { errors.push({ path: at, code: 'RULE_UNKNOWN', message: 'Regra inexistente neste template.' }); continue; }
    for (const field of Object.keys(value ?? {})) if (!(RULE_OVERRIDE_FIELDS as readonly string[]).includes(field)) errors.push({ path: `${at}.${field}`, code: 'FIELD_NOT_OVERRIDABLE', message: 'Este campo não pode ser alterado por equipamento.' });
    // Re-validate the merged rule, so an override can never produce an invalid or flapping rule.
    const merged = { ...base, ...value };
    const item = definition.items.find((candidate) => candidate.key === base.itemKey)!;
    for (const error of validateDefinition({ items: [item], rules: [merged] })) if (error.path.startsWith('rules[0]')) errors.push({ ...error, path: error.path.replace('rules[0]', at) });
  }
  return errors;
}

// --- Built-in templates ---------------------------------------------------------------------------------------------

export type BuiltInTemplate = { builtInKey: string; name: string; description: string; definition: TemplateDefinition };

const ticksToSeconds = 0.01;

export const BUILT_IN_TEMPLATES: readonly BuiltInTemplate[] = [
  {
    builtInKey: 'generic-snmp-device',
    name: 'Generic SNMP device',
    description: 'Uptime e tráfego por interface (IF-MIB, contadores de 64 bits) com uma regra conservadora de ausência de dados.',
    definition: {
      items: [
        { key: 'sys.uptime', name: 'System uptime', oid: '1.3.6.1.2.1.1.3.0', valueType: 'GAUGE', scale: ticksToSeconds, unit: 's', intervalMinutes: 5, retentionDays: 7 },
        { key: 'if.in_octets', name: 'Interface inbound traffic', oid: '1.3.6.1.2.1.31.1.1.1.6', perInterface: true, valueType: 'COUNTER', unit: 'B/s', intervalMinutes: 5, retentionDays: 7 },
        { key: 'if.out_octets', name: 'Interface outbound traffic', oid: '1.3.6.1.2.1.31.1.1.1.10', perInterface: true, valueType: 'COUNTER', unit: 'B/s', intervalMinutes: 5, retentionDays: 7 },
      ],
      rules: [
        { key: 'sys.no_data', name: 'No SNMP data for 30 minutes', itemKey: 'sys.uptime', function: 'LAST', noDataMinutes: 30, severity: 'WARNING' },
      ],
      unsupportedItems: [
        { key: 'sys.descr', name: 'System description', oid: '1.3.6.1.2.1.1.1.0', reason: 'TEXT_VALUE_NOT_SUPPORTED' },
      ],
    },
  },
  {
    builtInKey: 'linux-host-snmp',
    name: 'Linux host (SNMP)',
    description: 'Uptime (HOST-RESOURCES-MIB), carga, CPU livre e memória disponível (UCD-SNMP-MIB / net-snmp). OIDs que o equipamento não suporta aparecem como "não suportado".',
    definition: {
      items: [
        { key: 'host.uptime', name: 'Host uptime', oid: '1.3.6.1.2.1.25.1.1.0', valueType: 'GAUGE', scale: ticksToSeconds, unit: 's', intervalMinutes: 5, retentionDays: 7 },
        { key: 'cpu.load1', name: 'Load average (1 min)', oid: '1.3.6.1.4.1.2021.10.1.5.1', valueType: 'GAUGE', scale: 0.01, unit: 'load', intervalMinutes: 5, retentionDays: 7 },
        { key: 'cpu.idle', name: 'CPU idle', oid: '1.3.6.1.4.1.2021.11.11.0', valueType: 'GAUGE', unit: '%', intervalMinutes: 5, retentionDays: 7 },
        { key: 'mem.total', name: 'Memory total', oid: '1.3.6.1.4.1.2021.4.5.0', valueType: 'GAUGE', scale: 1024, unit: 'B', intervalMinutes: 60, retentionDays: 7 },
        { key: 'mem.available', name: 'Memory available', oid: '1.3.6.1.4.1.2021.4.6.0', valueType: 'GAUGE', scale: 1024, unit: 'B', intervalMinutes: 5, retentionDays: 7 },
      ],
      rules: [
        { key: 'cpu.idle_low', name: 'CPU busy (idle below 10 % for 15 min)', itemKey: 'cpu.idle', function: 'AVG', windowMinutes: 15, operator: 'LT', threshold: 10, recoveryOperator: 'GT', recoveryThreshold: 20, severity: 'HIGH' },
        { key: 'mem.available_low', name: 'Available memory below 256 MiB', itemKey: 'mem.available', function: 'AVG', windowMinutes: 15, operator: 'LT', threshold: 268435456, recoveryOperator: 'GT', recoveryThreshold: 402653184, severity: 'WARNING' },
        { key: 'host.no_data', name: 'No SNMP data for 30 minutes', itemKey: 'host.uptime', function: 'LAST', noDataMinutes: 30, severity: 'WARNING' },
      ],
    },
  },
  {
    builtInKey: 'switch-interfaces-snmp',
    name: 'Switch interfaces (SNMP)',
    description: 'Estado e contadores das interfaces descobertas (IF-MIB). A regra de link em baixo ignora portas desativadas administrativamente.',
    definition: {
      items: [
        { key: 'sw.if.oper_status', name: 'Interface operational status', oid: '1.3.6.1.2.1.2.2.1.8', perInterface: true, valueType: 'GAUGE', unit: 'state', intervalMinutes: 5, retentionDays: 7 },
        { key: 'sw.if.in_octets', name: 'Interface inbound traffic', oid: '1.3.6.1.2.1.31.1.1.1.6', perInterface: true, valueType: 'COUNTER', unit: 'B/s', intervalMinutes: 5, retentionDays: 7 },
        { key: 'sw.if.out_octets', name: 'Interface outbound traffic', oid: '1.3.6.1.2.1.31.1.1.1.10', perInterface: true, valueType: 'COUNTER', unit: 'B/s', intervalMinutes: 5, retentionDays: 7 },
        { key: 'sw.if.in_errors', name: 'Interface inbound errors', oid: '1.3.6.1.2.1.2.2.1.14', perInterface: true, valueType: 'COUNTER', unit: 'errors/s', intervalMinutes: 5, retentionDays: 7 },
      ],
      rules: [
        // ifOperStatus 1 = up. Ports that are administratively down are skipped (configurable per device).
        { key: 'sw.if.link_down', name: 'Link down', itemKey: 'sw.if.oper_status', function: 'LAST', operator: 'NE', threshold: 1, recoveryOperator: 'EQ', recoveryThreshold: 1, severity: 'HIGH', ignoreAdminDown: true },
        { key: 'sw.if.in_errors_high', name: 'Inbound errors above 1/s for 15 min', itemKey: 'sw.if.in_errors', function: 'AVG', windowMinutes: 15, operator: 'GT', threshold: 1, recoveryOperator: 'LT', recoveryThreshold: 0.1, severity: 'WARNING' },
      ],
    },
  },
];
