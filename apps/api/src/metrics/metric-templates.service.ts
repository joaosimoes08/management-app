import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@simoes/database';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/auth.service';
import { InfrastructureAccessService } from '../infrastructure/infrastructure-access.service';
import { CloneMetricTemplateDto, CreateMetricTemplateDto, MetricHistoryQueryDto, PropagateMetricTemplateDto, UpdateMetricItemOverrideDto, UpdateMetricRuleOverrideDto, UpdateMetricTemplateDto } from './dto';
import {
  BUILT_IN_TEMPLATES, FieldError, ITEM_OVERRIDE_FIELDS, LinkOverrides, METRIC_INTERVALS_MINUTES, METRIC_LIMITS, METRIC_RULE_FUNCTIONS, METRIC_RULE_OPERATORS,
  METRIC_SEVERITIES, METRIC_UNITS, METRIC_VALUE_TYPES, RULE_OVERRIDE_FIELDS, TemplateDefinition, validateDefinition, validateOverrides,
} from './metric-definitions';
import { ITEM_FIELDS, materialize, overriddenPaths, previewDevice, pruneOverrides, RULE_FIELDS, sameDefinition } from './metric-materialize';
import { lastValueFresh, METRIC_ALERT_SOURCE, metricAlertKey } from './metric-evaluation';

/** SNMP is only configured on network equipment (same rule as the SNMP module). */
export const METRIC_DEVICE_TYPES = ['SWITCH', 'ROUTER', 'FIREWALL'];
export const RAW_HISTORY_MAX_HOURS = 48;
export const HOURLY_HISTORY_MAX_DAYS = 30;
export const HISTORY_MAX_POINTS = 10_000;

type Tx = Prisma.TransactionClient;
type LinkRow = { id: string; templateId: string; deviceId: string; appliedVersion: number; overrides: Prisma.JsonValue; createdAt?: Date };
export type ApplyResult = { status: 'APPLIED' | 'UNCHANGED'; added: number; updated: number; archived: number; shared: number; droppedOverrides: string[] };

const err = (code: string, message: string, details?: unknown) => ({ code, message, ...(details === undefined ? {} : { details }) });
const notFound = () => new NotFoundException(err('METRIC_TEMPLATE_NOT_FOUND', 'Template de métricas não encontrado.'));
const asOverrides = (value: Prisma.JsonValue | null | undefined): LinkOverrides => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as LinkOverrides;
const asDefinition = (value: Prisma.JsonValue): TemplateDefinition => value as unknown as TemplateDefinition;
const json = (value: unknown) => value as Prisma.InputJsonValue;
const pick = (row: Record<string, unknown>, fields: readonly string[]) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null]));
const same = (a: Record<string, unknown>, b: Record<string, unknown>, fields: readonly string[]) => fields.every((field) => (a[field] ?? null) === (b[field] ?? null));

function invalid(fields: FieldError[], code = 'METRIC_TEMPLATE_INVALID', message = 'O template tem campos inválidos.') {
  return new BadRequestException(err(code, message, { fields }));
}

/**
 * Applies one template version + the link's overrides to its device: upserts the device's items and rules by stable key,
 * archives the ones the version no longer has (history is kept), and refuses keys owned by another linked template.
 * Overrides for removed keys are dropped. Exported for the integration tests.
 *
 * Link-time dedupe: an item whose data source (OID, per-interface, value type, scale) is already polled by an enabled,
 * active item of an older link on the same device is not created again; this link's rules use that item instead. The
 * oldest link polling a source owns it (its key, interval, retention and overrides apply; the sharing link's own interval
 * and retention for that key are not used). The device view shows an item's owning template (templateId / templateName) and the templates sharing it (sharedWith). When the
 * owner stops polling it (unlink, propagation, override), reapplySiblings hands the source back to the remaining links.
 */
export async function applyLink(tx: Tx, link: LinkRow, definition: TemplateDefinition, version: number, now = new Date()): Promise<ApplyResult> {
  const { kept, dropped } = pruneOverrides(asOverrides(link.overrides), definition);
  const target = materialize(definition, kept);
  const [items, rules] = await Promise.all([
    tx.metricItem.findMany({ where: { deviceId: link.deviceId } }),
    tx.metricAlertRule.findMany({ where: { deviceId: link.deviceId } }),
  ]);
  const conflicts = [
    ...target.items.filter((item) => items.some((row) => row.key === item.key && row.linkId !== link.id && !row.archivedAt)).map((item) => `items.${item.key}`),
    ...target.rules.filter((rule) => rules.some((row) => row.key === rule.key && row.linkId !== link.id && !row.archivedAt)).map((rule) => `rules.${rule.key}`),
  ];
  if (conflicts.length) throw new ConflictException(err('METRIC_KEY_CONFLICT', 'Outro template ligado a este equipamento já usa estas chaves.', { keys: conflicts }));
  let added = 0; let updated = 0; let archived = 0; let shared = 0;
  const itemIds = new Map<string, string>();
  const owned = new Set<string>();
  // Links linked before this one: the oldest link polling a source owns it.
  const older = new Set((await tx.metricTemplateLink.findMany({ where: { deviceId: link.deviceId, id: { not: link.id } }, select: { id: true, createdAt: true } }))
    .filter((row) => !link.createdAt || row.createdAt < link.createdAt).map((row) => row.id));
  for (const item of target.items) {
    const row = items.find((candidate) => candidate.key === item.key);
    const owner = item.enabled ? items.find((candidate) => candidate.linkId && older.has(candidate.linkId) && !candidate.archivedAt && candidate.enabled && sameSource(candidate, item)) : undefined;
    if (owner) { itemIds.set(item.key, owner.id); shared += 1; continue; }
    owned.add(item.key);
    const data = { ...item, linkId: link.id, archivedAt: null };
    if (!row) { const created = await tx.metricItem.create({ data: { ...data, deviceId: link.deviceId } }); itemIds.set(item.key, created.id); added += 1; continue; }
    itemIds.set(item.key, row.id);
    if (row.linkId === link.id && !row.archivedAt && same(row as never, item, ITEM_FIELDS)) continue;
    // A different source (OID, type, per-interface or scale) invalidates the stored raw counters and latest values.
    if (row.oid !== item.oid || row.valueType !== item.valueType || row.perInterface !== item.perInterface || row.scale !== item.scale) await tx.metricItemInstance.deleteMany({ where: { itemId: row.id } });
    await tx.metricItem.update({ where: { id: row.id }, data });
    if (row.archivedAt) added += 1; else updated += 1;
  }
  for (const row of items) if (row.linkId === link.id && !row.archivedAt && !owned.has(row.key)) { await tx.metricItem.update({ where: { id: row.id }, data: { archivedAt: now, enabled: false } }); archived += 1; }
  const ruleKeys = new Set<string>();
  for (const rule of target.rules) {
    ruleKeys.add(rule.key);
    const { itemKey, ...fields } = rule;
    const data = { ...fields, itemId: itemIds.get(itemKey)!, linkId: link.id, archivedAt: null };
    const row = rules.find((candidate) => candidate.key === rule.key);
    if (!row) { await tx.metricAlertRule.create({ data: { ...data, deviceId: link.deviceId } }); added += 1; continue; }
    if (row.linkId === link.id && !row.archivedAt && row.itemId === data.itemId && same(row as never, fields, RULE_FIELDS.filter((field) => field !== 'itemKey'))) continue;
    if (row.itemId !== data.itemId) await tx.metricRuleState.deleteMany({ where: { ruleId: row.id } });
    await tx.metricAlertRule.update({ where: { id: row.id }, data });
    if (row.archivedAt) added += 1; else updated += 1;
  }
  for (const row of rules) if (row.linkId === link.id && !row.archivedAt && !ruleKeys.has(row.key)) { await tx.metricAlertRule.update({ where: { id: row.id }, data: { archivedAt: now, enabled: false } }); await tx.metricRuleState.deleteMany({ where: { ruleId: row.id } }); archived += 1; }
  await tx.metricTemplateLink.update({ where: { id: link.id }, data: { appliedVersion: version, overrides: json(kept), lastPropagatedAt: now, lastErrorCode: null } });
  return { status: added || updated || archived ? 'APPLIED' : 'UNCHANGED', added, updated, archived, shared, droppedOverrides: dropped };
}

const sameSource = (row: { oid: string; perInterface: boolean; valueType: string; scale: number }, item: { oid: string; perInterface: boolean; valueType: string; scale: number }) =>
  row.oid === item.oid && row.perInterface === item.perInterface && row.valueType === item.valueType && row.scale === item.scale;

/** A link whose last apply failed (lastErrorCode set) is shown as FAILED. */
export const linkStatus = (link: { lastErrorCode: string | null }) => (link.lastErrorCode ? 'FAILED' : 'OK') as 'FAILED' | 'OK';

/**
 * Re-applies every other link on the device at its applied version, so links that shared an item of a template that
 * no longer polls that source (unlinked, changed or disabled) poll it themselves again. A sibling that can no longer
 * be applied (key conflict) is marked FAILED (lastErrorCode METRIC_KEY_CONFLICT), and its rules that point at an
 * archived item (the former owner's) are disabled and their states cleared, so no rule silently evaluates an item
 * nobody polls. The next successful apply of that link re-enables them from its definition.
 */
export async function reapplySiblings(tx: Tx, deviceId: string, exceptLinkId: string | null) {
  const siblings = await tx.metricTemplateLink.findMany({ where: { deviceId, ...(exceptLinkId ? { id: { not: exceptLinkId } } : {}) }, orderBy: { createdAt: 'asc' } });
  for (const sibling of siblings) {
    const version = await tx.metricTemplateVersion.findUnique({ where: { templateId_version: { templateId: sibling.templateId, version: sibling.appliedVersion } } });
    if (!version) continue;
    try {
      await applyLink(tx, sibling, asDefinition(version.definition), sibling.appliedVersion);
    } catch (error) {
      // applyLink only throws before writing (key conflicts), so the transaction is still usable.
      if (!(error instanceof ConflictException)) throw error;
      const stranded = (await tx.metricAlertRule.findMany({ where: { linkId: sibling.id, archivedAt: null, item: { archivedAt: { not: null } } }, select: { id: true } })).map((rule) => rule.id);
      if (stranded.length) {
        await tx.metricRuleState.deleteMany({ where: { ruleId: { in: stranded } } });
        await tx.metricAlertRule.updateMany({ where: { id: { in: stranded } }, data: { enabled: false } });
      }
      await tx.metricTemplateLink.update({ where: { id: sibling.id }, data: { lastErrorCode: 'METRIC_KEY_CONFLICT' } });
    }
  }
}

/** Archives everything a link created on its device (history and trends stay), then deletes the link. */
export async function unlinkLink(tx: Tx, linkId: string, now = new Date()) {
  const rules = await tx.metricAlertRule.findMany({ where: { linkId, archivedAt: null }, select: { id: true } });
  await tx.metricRuleState.deleteMany({ where: { ruleId: { in: rules.map((rule) => rule.id) } } });
  const [items, archivedRules] = await Promise.all([
    tx.metricItem.updateMany({ where: { linkId, archivedAt: null }, data: { archivedAt: now, enabled: false } }),
    tx.metricAlertRule.updateMany({ where: { linkId, archivedAt: null }, data: { archivedAt: now, enabled: false } }),
  ]);
  const link = await tx.metricTemplateLink.delete({ where: { id: linkId } });
  await reapplySiblings(tx, link.deviceId, null);
  return { items: items.count, rules: archivedRules.count };
}

/** Creates or updates the built-in templates by builtInKey; a new version only when the shipped definition changed. */
export async function seedBuiltInTemplates(prisma: PrismaClient) {
  const result: Array<{ builtInKey: string; action: 'CREATED' | 'UPDATED' | 'UNCHANGED' }> = [];
  for (const builtIn of BUILT_IN_TEMPLATES) {
    const errors = validateDefinition(builtIn.definition);
    if (errors.length) throw new Error(`Built-in template ${builtIn.builtInKey} is invalid: ${errors.map((error) => `${error.path} ${error.code}`).join(', ')}`);
    await prisma.$transaction(async (tx) => {
      const existing = await tx.metricTemplate.findUnique({ where: { builtInKey: builtIn.builtInKey }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
      if (!existing) {
        await tx.metricTemplate.create({ data: { name: builtIn.name, description: builtIn.description, builtInKey: builtIn.builtInKey, currentVersion: 1, versions: { create: { version: 1, definition: json(builtIn.definition), changeNote: 'Built-in' } } } });
        result.push({ builtInKey: builtIn.builtInKey, action: 'CREATED' }); return;
      }
      if (existing.versions[0] && sameDefinition(existing.versions[0].definition, builtIn.definition) && existing.description === builtIn.description) { result.push({ builtInKey: builtIn.builtInKey, action: 'UNCHANGED' }); return; }
      const version = existing.currentVersion + 1;
      await tx.metricTemplateVersion.create({ data: { templateId: existing.id, version, definition: json(builtIn.definition), changeNote: 'Built-in update' } });
      await tx.metricTemplate.update({ where: { id: existing.id }, data: { currentVersion: version, description: builtIn.description, revision: { increment: 1 } } });
      result.push({ builtInKey: builtIn.builtInKey, action: 'UPDATED' });
    });
  }
  return result;
}

/**
 * Metrics templates MVP: versioned templates, links to SNMP devices with per-device overrides, preview and propagation,
 * the device Metrics tab (latest values, rule states) and item history (raw / hourly / daily).
 */
@Injectable()
export class MetricTemplatesService implements OnModuleInit {
  private readonly logger = new Logger('MetricTemplates');
  constructor(private readonly prisma: PrismaClient, private readonly audit: AuditService, private readonly access: InfrastructureAccessService) {}

  async onModuleInit() {
    try {
      const seeded = await seedBuiltInTemplates(this.prisma);
      const changed = seeded.filter((entry) => entry.action !== 'UNCHANGED');
      if (changed.length) this.logger.log(`Built-in metric templates: ${changed.map((entry) => `${entry.builtInKey} ${entry.action}`).join(', ')}`);
    } catch (error) {
      this.logger.warn(`Built-in metric templates were not seeded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  options() {
    return {
      valueTypes: METRIC_VALUE_TYPES, functions: METRIC_RULE_FUNCTIONS, operators: METRIC_RULE_OPERATORS, severities: METRIC_SEVERITIES,
      intervalsMinutes: METRIC_INTERVALS_MINUTES, units: METRIC_UNITS, limits: METRIC_LIMITS,
      itemOverrideFields: ITEM_OVERRIDE_FIELDS, ruleOverrideFields: RULE_OVERRIDE_FIELDS, deviceTypes: METRIC_DEVICE_TYPES, alertSource: METRIC_ALERT_SOURCE,
      history: { rawMaxHours: RAW_HISTORY_MAX_HOURS, hourlyMaxDays: HOURLY_HISTORY_MAX_DAYS, maxPoints: HISTORY_MAX_POINTS },
    };
  }

  // --- Templates ----------------------------------------------------------------------------------------------------

  async list(user: AuthenticatedUser) {
    const templates = await this.prisma.metricTemplate.findMany({ orderBy: [{ builtInKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }], include: { links: { select: { deviceId: true, appliedVersion: true } } } });
    const definitions = await this.prisma.metricTemplateVersion.findMany({ where: { OR: templates.map((template) => ({ templateId: template.id, version: template.currentVersion })) }, select: { templateId: true, definition: true } });
    const byTemplate = new Map(definitions.map((row) => [row.templateId, asDefinition(row.definition)]));
    const readable = await this.access.readableDeviceIds(user, templates.flatMap((template) => template.links.map((link) => link.deviceId)));
    return templates.map((template) => {
      const definition = byTemplate.get(template.id);
      const links = template.links.filter((link) => readable.has(link.deviceId));
      return {
        id: template.id, name: template.name, description: template.description, builtIn: template.builtInKey !== null, builtInKey: template.builtInKey,
        currentVersion: template.currentVersion, revision: template.revision, itemCount: definition?.items.length ?? 0, ruleCount: definition?.rules.length ?? 0,
        linkedDevices: links.length, outdatedDevices: links.filter((link) => link.appliedVersion !== template.currentVersion).length,
        updatedAt: template.updatedAt,
      };
    });
  }

  private async template(id: string) {
    const template = await this.prisma.metricTemplate.findUnique({ where: { id } });
    if (!template) throw notFound();
    return template;
  }

  private async definitionOf(templateId: string, version: number) {
    const row = await this.prisma.metricTemplateVersion.findUnique({ where: { templateId_version: { templateId, version } } });
    if (!row) throw new NotFoundException(err('METRIC_TEMPLATE_VERSION_NOT_FOUND', 'Versão do template não encontrada.'));
    return asDefinition(row.definition);
  }

  async get(user: AuthenticatedUser, id: string) {
    const template = await this.template(id);
    const [definition, versions, links] = await Promise.all([
      this.definitionOf(id, template.currentVersion),
      this.prisma.metricTemplateVersion.findMany({ where: { templateId: id }, orderBy: { version: 'desc' }, select: { version: true, changeNote: true, createdById: true, createdAt: true } }),
      this.prisma.metricTemplateLink.findMany({ where: { templateId: id }, include: { device: { select: { id: true, name: true, type: true, managementIp: true, siteId: true } } }, orderBy: { createdAt: 'asc' } }),
    ]);
    const readable = await this.access.readableDeviceIds(user, links.map((link) => link.deviceId));
    return {
      id: template.id, name: template.name, description: template.description, builtIn: template.builtInKey !== null, builtInKey: template.builtInKey,
      currentVersion: template.currentVersion, revision: template.revision, definition, versions, createdAt: template.createdAt, updatedAt: template.updatedAt,
      links: links.filter((link) => readable.has(link.deviceId)).map((link) => ({
        deviceId: link.deviceId, device: link.device, appliedVersion: link.appliedVersion, outdated: link.appliedVersion !== template.currentVersion,
        overrides: asOverrides(link.overrides), overrideCount: overriddenPaths(asOverrides(link.overrides)).length,
        lastPropagatedAt: link.lastPropagatedAt, lastErrorCode: link.lastErrorCode, status: linkStatus(link), linkedAt: link.createdAt,
      })),
    };
  }

  async version(id: string, version: number) {
    await this.template(id);
    const row = await this.prisma.metricTemplateVersion.findUnique({ where: { templateId_version: { templateId: id, version } } });
    if (!row) throw new NotFoundException(err('METRIC_TEMPLATE_VERSION_NOT_FOUND', 'Versão do template não encontrada.'));
    return { templateId: id, version: row.version, definition: row.definition, changeNote: row.changeNote, createdById: row.createdById, createdAt: row.createdAt };
  }

  private checkDefinition(definition: unknown) {
    const errors = validateDefinition(definition);
    if (errors.length) throw invalid(errors);
    const value = definition as TemplateDefinition;
    // Only the documented shape is stored (unknown keys dropped by re-materialising through the known fields).
    return { items: value.items, rules: value.rules, ...(value.unsupportedItems ? { unsupportedItems: value.unsupportedItems } : {}) } as TemplateDefinition;
  }

  private async nameFree(name: string, exceptId?: string) {
    const clash = await this.prisma.metricTemplate.findFirst({ where: { name: { equals: name.trim(), mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
    if (clash) throw new ConflictException(err('METRIC_TEMPLATE_NAME_TAKEN', 'Já existe um template com este nome.'));
  }

  async create(user: AuthenticatedUser, dto: CreateMetricTemplateDto) {
    const definition = this.checkDefinition(dto.definition);
    await this.nameFree(dto.name);
    const template = await this.prisma.metricTemplate.create({ data: {
      name: dto.name.trim(), description: dto.description?.trim() || null, createdById: user.id, updatedById: user.id, currentVersion: 1,
      versions: { create: { version: 1, definition: json(definition), changeNote: dto.changeNote ?? null, createdById: user.id } },
    } });
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_CREATED', entityType: 'MetricTemplate', entityId: template.id, metadata: { name: template.name, version: 1, items: definition.items.length, rules: definition.rules.length } });
    return this.get(user, template.id);
  }

  async update(user: AuthenticatedUser, id: string, dto: UpdateMetricTemplateDto) {
    const template = await this.template(id);
    if (template.builtInKey) throw new ConflictException(err('METRIC_TEMPLATE_BUILT_IN_READ_ONLY', 'Os templates incluídos não podem ser alterados; cria uma cópia.'));
    const stale = dto.expectedVersion !== template.currentVersion || (dto.expectedRevision !== undefined && dto.expectedRevision !== template.revision);
    if (stale) throw new ConflictException(err('METRIC_TEMPLATE_VERSION_CONFLICT', 'O template foi alterado entretanto. Recarrega e volta a tentar.', { currentVersion: template.currentVersion, revision: template.revision }));
    if (dto.name !== undefined) await this.nameFree(dto.name, id);
    const current = await this.definitionOf(id, template.currentVersion);
    const definition = dto.definition === undefined ? null : this.checkDefinition(dto.definition);
    const newVersion = definition && !sameDefinition(definition, current) ? template.currentVersion + 1 : null;
    await this.prisma.$transaction(async (tx) => {
      // Optimistic lock: only the revision read above can be replaced; every save bumps it (also name/description-only saves).
      const updated = await tx.metricTemplate.updateMany({ where: { id, currentVersion: template.currentVersion, revision: template.revision }, data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}), ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
        ...(newVersion ? { currentVersion: newVersion } : {}), revision: { increment: 1 }, updatedById: user.id,
      } });
      if (!updated.count) throw new ConflictException(err('METRIC_TEMPLATE_VERSION_CONFLICT', 'O template foi alterado entretanto. Recarrega e volta a tentar.'));
      if (newVersion) await tx.metricTemplateVersion.create({ data: { templateId: id, version: newVersion, definition: json(definition), changeNote: dto.changeNote ?? null, createdById: user.id } });
    });
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_UPDATED', entityType: 'MetricTemplate', entityId: id, metadata: { fromVersion: template.currentVersion, toVersion: newVersion ?? template.currentVersion, newVersion: Boolean(newVersion), name: dto.name, changeNote: dto.changeNote ?? null } });
    return this.get(user, id);
  }

  async clone(user: AuthenticatedUser, id: string, dto: CloneMetricTemplateDto) {
    const source = await this.template(id);
    const definition = await this.definitionOf(id, source.currentVersion);
    await this.nameFree(dto.name);
    const template = await this.prisma.metricTemplate.create({ data: {
      name: dto.name.trim(), description: source.description, createdById: user.id, updatedById: user.id, currentVersion: 1,
      versions: { create: { version: 1, definition: json(definition), changeNote: `Cópia de ${source.name} v${source.currentVersion}`, createdById: user.id } },
    } });
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_CLONED', entityType: 'MetricTemplate', entityId: template.id, metadata: { sourceTemplateId: id, sourceVersion: source.currentVersion, name: template.name } });
    return this.get(user, template.id);
  }

  async remove(user: AuthenticatedUser, id: string) {
    const template = await this.template(id);
    if (template.builtInKey) throw new ConflictException(err('METRIC_TEMPLATE_BUILT_IN_READ_ONLY', 'Os templates incluídos não podem ser apagados.'));
    const links = await this.prisma.metricTemplateLink.count({ where: { templateId: id } });
    if (links) throw new ConflictException(err('METRIC_TEMPLATE_IN_USE', 'Desliga o template de todos os equipamentos antes de o apagar.', { linkedDevices: links }));
    await this.prisma.metricTemplate.delete({ where: { id } });
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_DELETED', entityType: 'MetricTemplate', entityId: id, metadata: { name: template.name, version: template.currentVersion } });
    return { success: true };
  }

  // --- Links, preview, propagation ----------------------------------------------------------------------------------

  private async eligibleDevice(user: AuthenticatedUser, deviceId: string, action: 'READ' | 'UPDATE') {
    await this.access.assertDevice(user, action, deviceId);
    const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { id: true, name: true, type: true, status: true, snmpConfig: { select: { id: true } } } });
    if (!device) throw new NotFoundException(err('DEVICE_NOT_FOUND', 'Equipamento não encontrado.'));
    return device;
  }

  async link(user: AuthenticatedUser, id: string, deviceIds: string[]) {
    const template = await this.template(id);
    const definition = await this.definitionOf(id, template.currentVersion);
    const results: Array<{ deviceId: string; status: 'LINKED' | 'ALREADY_LINKED' | 'FAILED'; code?: string; message?: string; details?: unknown }> = [];
    for (const deviceId of [...new Set(deviceIds)]) {
      try {
        const device = await this.eligibleDevice(user, deviceId, 'UPDATE');
        if (!METRIC_DEVICE_TYPES.includes(device.type) || !device.snmpConfig) throw new BadRequestException(err('METRIC_DEVICE_NOT_SNMP', 'Só equipamentos de rede com SNMP configurado podem receber templates de métricas.'));
        const existing = await this.prisma.metricTemplateLink.findUnique({ where: { templateId_deviceId: { templateId: id, deviceId } } });
        if (existing) { results.push({ deviceId, status: 'ALREADY_LINKED' }); continue; }
        const applied = await this.prisma.$transaction(async (tx) => {
          const link = await tx.metricTemplateLink.create({ data: { templateId: id, deviceId, appliedVersion: template.currentVersion, createdById: user.id } });
          return applyLink(tx, link, definition, template.currentVersion);
        });
        await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_LINKED', entityType: 'Device', entityId: deviceId, metadata: { templateId: id, templateName: template.name, version: template.currentVersion, added: applied.added } });
        results.push({ deviceId, status: 'LINKED' });
      } catch (error) {
        results.push({ deviceId, status: 'FAILED', ...publicError(error) });
      }
    }
    return { templateId: id, version: template.currentVersion, results };
  }

  async unlink(user: AuthenticatedUser, id: string, deviceId: string) {
    const template = await this.template(id);
    await this.eligibleDevice(user, deviceId, 'UPDATE');
    const link = await this.prisma.metricTemplateLink.findUnique({ where: { templateId_deviceId: { templateId: id, deviceId } } });
    if (!link) throw new NotFoundException(err('METRIC_TEMPLATE_LINK_NOT_FOUND', 'Este template não está ligado ao equipamento.'));
    const archived = await this.prisma.$transaction((tx) => unlinkLink(tx, link.id));
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_UNLINKED', entityType: 'Device', entityId: deviceId, metadata: { templateId: id, templateName: template.name, appliedVersion: link.appliedVersion, archivedItems: archived.items, archivedRules: archived.rules } });
    return { success: true, archivedItems: archived.items, archivedRules: archived.rules };
  }

  async preview(user: AuthenticatedUser, id: string) {
    const template = await this.template(id);
    const next = await this.definitionOf(id, template.currentVersion);
    const links = await this.prisma.metricTemplateLink.findMany({ where: { templateId: id }, include: { device: { select: { name: true } } }, orderBy: { createdAt: 'asc' } });
    const readable = await this.access.readableDeviceIds(user, links.map((link) => link.deviceId));
    const versions = new Map<number, TemplateDefinition>();
    const devices = [];
    for (const link of links.filter((row) => readable.has(row.deviceId))) {
      if (!versions.has(link.appliedVersion)) versions.set(link.appliedVersion, await this.definitionOf(id, link.appliedVersion).catch(() => ({ items: [], rules: [] })));
      const overrides = asOverrides(link.overrides);
      const diff = previewDevice(versions.get(link.appliedVersion)!, next, overrides);
      const errors = validateOverrides(pruneOverrides(overrides, next).kept, next);
      devices.push({
        deviceId: link.deviceId, deviceName: link.device.name, fromVersion: link.appliedVersion, toVersion: template.currentVersion,
        status: errors.length ? 'BLOCKED' : diff.changes.length || diff.droppedOverrides.length ? 'CHANGES' : 'UNCHANGED',
        ...diff, errors,
      });
    }
    return { templateId: id, toVersion: template.currentVersion, devices };
  }

  async propagate(user: AuthenticatedUser, id: string, dto: PropagateMetricTemplateDto) {
    const template = await this.template(id);
    if (dto.expectedVersion !== template.currentVersion) throw new ConflictException(err('METRIC_TEMPLATE_VERSION_CONFLICT', 'O template foi alterado depois da pré-visualização. Volta a pré-visualizar.', { currentVersion: template.currentVersion }));
    const definition = await this.definitionOf(id, template.currentVersion);
    const links = await this.prisma.metricTemplateLink.findMany({ where: { templateId: id, ...(dto.deviceIds ? { deviceId: { in: dto.deviceIds } } : {}) } });
    const results: Array<{ deviceId: string; status: 'APPLIED' | 'UNCHANGED' | 'FAILED'; added?: number; updated?: number; archived?: number; droppedOverrides?: string[]; code?: string; message?: string; details?: unknown }> = [];
    for (const deviceId of dto.deviceIds ?? []) if (!links.some((link) => link.deviceId === deviceId)) results.push({ deviceId, status: 'FAILED', code: 'METRIC_TEMPLATE_LINK_NOT_FOUND', message: 'Este template não está ligado ao equipamento.' });
    for (const link of links) {
      try {
        await this.access.assertDevice(user, 'UPDATE', link.deviceId);
        const errors = validateOverrides(pruneOverrides(asOverrides(link.overrides), definition).kept, definition);
        if (errors.length) throw invalid(errors, 'METRIC_OVERRIDE_INVALID', 'As alterações deste equipamento não são válidas na nova versão.');
        const applied = await this.prisma.$transaction(async (tx) => {
          const result = await applyLink(tx, link, definition, template.currentVersion);
          if (result.status === 'APPLIED') await reapplySiblings(tx, link.deviceId, link.id);
          return result;
        });
        results.push({ deviceId: link.deviceId, ...applied });
      } catch (error) {
        const failure = publicError(error);
        if (!(error instanceof NotFoundException) && !isForbidden(error)) await this.prisma.metricTemplateLink.update({ where: { id: link.id }, data: { lastErrorCode: failure.code } }).catch(() => undefined);
        results.push({ deviceId: link.deviceId, status: 'FAILED', ...failure });
      }
    }
    await this.audit.record({ userId: user.id, action: 'METRIC_TEMPLATE_PROPAGATED', entityType: 'MetricTemplate', entityId: id, metadata: {
      version: template.currentVersion, applied: results.filter((row) => row.status === 'APPLIED').length, unchanged: results.filter((row) => row.status === 'UNCHANGED').length,
      failed: results.filter((row) => row.status === 'FAILED').map((row) => ({ deviceId: row.deviceId, code: row.code })),
    } });
    return { templateId: id, version: template.currentVersion, results };
  }

  // --- Device Metrics tab -------------------------------------------------------------------------------------------

  async device(user: AuthenticatedUser, deviceId: string) {
    const device = await this.eligibleDevice(user, deviceId, 'READ');
    const now = new Date();
    const [links, items, rules, alerts] = await Promise.all([
      this.prisma.metricTemplateLink.findMany({ where: { deviceId }, include: { template: { select: { id: true, name: true, currentVersion: true, builtInKey: true } } }, orderBy: { createdAt: 'asc' } }),
      this.prisma.metricItem.findMany({ where: { deviceId, archivedAt: null }, include: { instances: { orderBy: { instance: 'asc' }, take: METRIC_LIMITS.instancesPerItem } }, orderBy: { key: 'asc' } }),
      this.prisma.metricAlertRule.findMany({ where: { deviceId, archivedAt: null }, include: { states: true, item: { select: { key: true } } }, orderBy: { key: 'asc' } }),
      this.prisma.operationalAlert.findMany({ where: { source: METRIC_ALERT_SOURCE, entityId: deviceId, status: { not: 'RESOLVED' } }, select: { id: true, dedupKey: true, status: true, severity: true } }),
    ]);
    const overridesByLink = new Map(links.map((link) => [link.id, asOverrides(link.overrides)]));
    const templateByLink = new Map(links.map((link) => [link.id, link.template]));
    const sharedWith = await this.sharedWith(links, items);
    const alertByKey = new Map(alerts.map((alert) => [alert.dedupKey, alert]));
    return {
      deviceId, deviceName: device.name, snmpConfigured: Boolean(device.snmpConfig), eligible: METRIC_DEVICE_TYPES.includes(device.type) && Boolean(device.snmpConfig),
      links: links.map((link) => ({
        templateId: link.templateId, templateName: link.template.name, builtIn: link.template.builtInKey !== null, appliedVersion: link.appliedVersion,
        currentVersion: link.template.currentVersion, outdated: link.appliedVersion !== link.template.currentVersion,
        overrides: asOverrides(link.overrides), lastPropagatedAt: link.lastPropagatedAt, lastErrorCode: link.lastErrorCode, status: linkStatus(link),
      })),
      items: items.map((item) => {
        const fresh = (instance: { lastOkAt: Date | null }) => lastValueFresh(instance.lastOkAt, item.intervalMinutes, now);
        return {
          id: item.id, key: item.key, name: item.name, oid: item.oid, perInterface: item.perInterface, valueType: item.valueType, unit: item.unit, scale: item.scale,
          intervalMinutes: item.intervalMinutes, retentionDays: item.retentionDays, enabled: item.enabled, lastPolledAt: item.lastPolledAt,
          templateId: item.linkId ? templateByLink.get(item.linkId)?.id ?? null : null, templateName: item.linkId ? templateByLink.get(item.linkId)?.name ?? null : null,
          overriddenFields: Object.keys((item.linkId ? overridesByLink.get(item.linkId)?.items?.[item.key] : undefined) ?? {}),
          // Other linked templates whose key reads this item's source: they use this item (and its interval and
          // retention) instead of polling it again, oldest link first. The owner is templateId / templateName above.
          sharedWith: sharedWith.get(item.id) ?? [],
          instances: item.instances.map((instance) => ({
            instance: instance.instance, label: instance.label, adminUp: instance.adminUp, value: fresh(instance) ? instance.lastValue : null,
            lastOutcome: instance.lastOutcome, lastObservedAt: instance.lastObservedAt, lastOkAt: instance.lastOkAt,
            status: !item.enabled ? 'DISABLED' : instance.lastOutcome === 'NO_SUCH_OBJECT' ? 'UNSUPPORTED' : fresh(instance) ? (instance.lastOutcome === 'OK' ? 'OK' : 'ERROR') : 'NO_DATA',
          })),
          status: !item.enabled ? 'DISABLED' : !item.lastPolledAt ? 'PENDING' : item.instances.some((instance) => fresh(instance)) ? 'OK' : item.instances.some((instance) => instance.lastOutcome === 'NO_SUCH_OBJECT') ? 'UNSUPPORTED' : 'NO_DATA',
        };
      }),
      rules: rules.map((rule) => ({
        id: rule.id, key: rule.key, name: rule.name, itemKey: rule.item.key, function: rule.function, windowMinutes: rule.windowMinutes,
        operator: rule.operator, threshold: rule.threshold, recoveryOperator: rule.recoveryOperator, recoveryThreshold: rule.recoveryThreshold,
        noDataMinutes: rule.noDataMinutes, severity: rule.severity, ignoreAdminDown: rule.ignoreAdminDown, enabled: rule.enabled,
        templateId: rule.linkId ? templateByLink.get(rule.linkId)?.id ?? null : null,
        overriddenFields: Object.keys((rule.linkId ? overridesByLink.get(rule.linkId)?.rules?.[rule.key] : undefined) ?? {}),
        states: rule.states.map((state) => ({ instance: state.instance, state: state.state, since: state.since, lastValue: state.lastValue, lastEvaluatedAt: state.lastEvaluatedAt, alert: alertByKey.get(metricAlertKey(rule.id, state.instance)) ?? null })),
      })),
    };
  }

  /** Per item id, the templates (other than its owner) whose enabled key is served by that item through dedupe. */
  private async sharedWith(links: Array<{ id: string; templateId: string; appliedVersion: number; overrides: Prisma.JsonValue; template: { name: string } }>, items: Array<{ id: string; key: string; linkId: string | null; enabled: boolean; oid: string; perInterface: boolean; valueType: string; scale: number }>) {
    const result = new Map<string, Array<{ templateId: string; templateName: string; key: string }>>();
    if (links.length < 2) return result;
    const versions = await this.prisma.metricTemplateVersion.findMany({ where: { OR: links.map((link) => ({ templateId: link.templateId, version: link.appliedVersion })) }, select: { templateId: true, version: true, definition: true } });
    for (const link of links) {
      const version = versions.find((row) => row.templateId === link.templateId && row.version === link.appliedVersion);
      if (!version) continue;
      const target = materialize(asDefinition(version.definition), pruneOverrides(asOverrides(link.overrides), asDefinition(version.definition)).kept);
      for (const entry of target.items) {
        if (!entry.enabled || items.some((row) => row.linkId === link.id && row.key === entry.key)) continue;
        const owner = items.find((row) => row.linkId && row.linkId !== link.id && row.enabled && sameSource(row, entry));
        if (owner) result.set(owner.id, [...(result.get(owner.id) ?? []), { templateId: link.templateId, templateName: link.template.name, key: entry.key }]);
      }
    }
    return result;
  }

  async history(user: AuthenticatedUser, deviceId: string, itemId: string, query: MetricHistoryQueryDto) {
    await this.eligibleDevice(user, deviceId, 'READ');
    const item = await this.prisma.metricItem.findFirst({ where: { id: itemId, deviceId } });
    if (!item) throw new NotFoundException(err('METRIC_ITEM_NOT_FOUND', 'Item de métrica não encontrado.'));
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 24 * 3_600_000);
    if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime()) || from >= to) throw new BadRequestException(err('METRIC_HISTORY_RANGE_INVALID', 'Intervalo de datas inválido.'));
    if (to.getTime() - from.getTime() > METRIC_LIMITS.dailyTrendRetentionDays * 86_400_000) throw new BadRequestException(err('METRIC_HISTORY_RANGE_INVALID', `O intervalo máximo é de ${METRIC_LIMITS.dailyTrendRetentionDays} dias.`));
    if (item.perInterface && !query.instance) throw new BadRequestException(err('METRIC_INSTANCE_REQUIRED', 'Escolhe a interface (instance) deste item.'));
    const instance = item.perInterface ? query.instance! : '';
    const hours = (to.getTime() - from.getTime()) / 3_600_000;
    const resolution = !query.resolution || query.resolution === 'AUTO' ? (hours <= RAW_HISTORY_MAX_HOURS ? 'RAW' : hours <= HOURLY_HISTORY_MAX_DAYS * 24 ? 'HOURLY' : 'DAILY') : query.resolution;
    let points: Array<{ t: Date; value: number | null; min?: number; max?: number; count?: number; outcome?: string }>;
    let truncated = false;
    if (resolution === 'RAW') {
      const rows = await this.prisma.metricSample.findMany({ where: { itemId, instance, observedAt: { gte: from, lt: to } }, orderBy: { observedAt: 'asc' }, take: HISTORY_MAX_POINTS + 1, select: { observedAt: true, value: true, outcome: true } });
      truncated = rows.length > HISTORY_MAX_POINTS;
      points = rows.slice(0, HISTORY_MAX_POINTS).map((row) => ({ t: row.observedAt, value: row.value, outcome: row.outcome }));
    } else {
      const rows = await this.prisma.metricTrend.findMany({ where: { itemId, instance, period: resolution === 'HOURLY' ? 'HOUR' : 'DAY', bucketStart: { gte: from, lt: to } }, orderBy: { bucketStart: 'asc' }, take: HISTORY_MAX_POINTS + 1 });
      truncated = rows.length > HISTORY_MAX_POINTS;
      points = rows.slice(0, HISTORY_MAX_POINTS).map((row) => ({ t: row.bucketStart, value: row.avg, min: row.min, max: row.max, count: row.count }));
    }
    const step = resolution === 'RAW' ? item.intervalMinutes * 60_000 : resolution === 'HOURLY' ? 3_600_000 : 86_400_000;
    const rules = await this.prisma.metricAlertRule.findMany({ where: { itemId, archivedAt: null }, select: { id: true, key: true, name: true, function: true, windowMinutes: true, operator: true, threshold: true, recoveryOperator: true, recoveryThreshold: true, severity: true, enabled: true } });
    return { itemId, key: item.key, name: item.name, unit: item.unit, instance, from, to, resolution, truncated, points, gaps: findGaps(points, step), thresholds: rules };
  }

  // --- Per-device overrides -----------------------------------------------------------------------------------------

  private async linkForEntry(deviceId: string, kind: 'items' | 'rules', key: string) {
    const row = kind === 'items'
      ? await this.prisma.metricItem.findUnique({ where: { deviceId_key: { deviceId, key } }, select: { linkId: true, archivedAt: true } })
      : await this.prisma.metricAlertRule.findUnique({ where: { deviceId_key: { deviceId, key } }, select: { linkId: true, archivedAt: true } });
    if (!row || row.archivedAt) throw new NotFoundException(err(kind === 'items' ? 'METRIC_ITEM_NOT_FOUND' : 'METRIC_RULE_NOT_FOUND', kind === 'items' ? 'Item de métrica não encontrado.' : 'Regra de alerta não encontrada.'));
    if (!row.linkId) throw new ConflictException(err('METRIC_ENTRY_NOT_LINKED', 'Este item já não pertence a um template.'));
    const link = await this.prisma.metricTemplateLink.findUnique({ where: { id: row.linkId } });
    if (!link) throw new ConflictException(err('METRIC_ENTRY_NOT_LINKED', 'Este item já não pertence a um template.'));
    return link;
  }

  async updateOverride(user: AuthenticatedUser, deviceId: string, kind: 'items' | 'rules', key: string, dto: UpdateMetricItemOverrideDto | UpdateMetricRuleOverrideDto) {
    await this.eligibleDevice(user, deviceId, 'UPDATE');
    const link = await this.linkForEntry(deviceId, kind, key);
    const definition = await this.definitionOf(link.templateId, link.appliedVersion);
    const fields = kind === 'items' ? ITEM_OVERRIDE_FIELDS : RULE_OVERRIDE_FIELDS;
    const overrides = asOverrides(link.overrides);
    const before = { ...((overrides[kind] ?? {})[key] ?? {}) } as Record<string, unknown>;
    const entry = { ...before };
    for (const field of dto.reset ?? []) delete entry[field];
    for (const field of fields) if ((dto as Record<string, unknown>)[field] !== undefined) entry[field] = (dto as Record<string, unknown>)[field];
    // A value equal to the template's is not an override.
    const base = materialize(definition)[kind].find((row) => row.key === key) as Record<string, unknown> | undefined;
    for (const field of Object.keys(entry)) if (base && (base[field] ?? null) === (entry[field] ?? null)) delete entry[field];
    const next: LinkOverrides = { ...overrides, [kind]: { ...(overrides[kind] ?? {}), [key]: entry } };
    if (!Object.keys(entry).length) delete (next[kind] as Record<string, unknown>)[key];
    const errors = validateOverrides(next, definition);
    if (errors.length) throw invalid(errors, 'METRIC_OVERRIDE_INVALID', 'O valor alterado não é válido para esta regra.');
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.metricTemplateLink.update({ where: { id: link.id }, data: { overrides: json(next) } });
      await applyLink(tx, row, definition, link.appliedVersion);
      if (kind === 'items') await reapplySiblings(tx, deviceId, link.id);
    });
    await this.audit.record({ userId: user.id, action: 'METRIC_OVERRIDE_UPDATED', entityType: 'Device', entityId: deviceId, metadata: { templateId: link.templateId, kind: kind === 'items' ? 'ITEM' : 'RULE', key, before, after: entry } });
    return this.device(user, deviceId);
  }
}

/** Gaps longer than two steps between consecutive points with a value (null values break the line too). */
export function findGaps(points: Array<{ t: Date; value: number | null }>, stepMs: number) {
  const gaps: Array<{ from: Date; to: Date }> = [];
  let last: Date | null = null;
  for (const point of points) {
    if (point.value === null) continue;
    if (last && point.t.getTime() - last.getTime() > stepMs * 2) gaps.push({ from: last, to: point.t });
    last = point.t;
  }
  return gaps;
}

function isForbidden(error: unknown) { return error instanceof Error && error.constructor.name === 'ForbiddenException'; }

function publicError(error: unknown): { code: string; message: string; details?: unknown } {
  const response = typeof (error as { getResponse?: () => unknown })?.getResponse === 'function' ? (error as { getResponse: () => unknown }).getResponse() : null;
  if (response && typeof response === 'object') {
    const value = response as Record<string, unknown>;
    const status = (error as { getStatus?: () => number }).getStatus?.() ?? 500;
    return { code: typeof value.code === 'string' ? value.code : `HTTP_${status}`, message: typeof value.message === 'string' ? value.message : 'Não foi possível aplicar o template.', ...(value.details ? { details: value.details } : {}) };
  }
  return { code: 'METRIC_APPLY_FAILED', message: 'Não foi possível aplicar o template.' };
}
