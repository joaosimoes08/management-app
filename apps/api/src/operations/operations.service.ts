import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, MessageEvent, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ALERT_SEVERITY_RANK, alertPolicyDecision } from './alert-policy';
import { NotificationDeliveryService } from '../notifications/delivery/notification-delivery.service';
import { PrismaClient } from '@simoes/database';
import Redis from 'ioredis';
import { Observable, Subject } from 'rxjs';
import { AuditService } from '../audit/audit.service';
import { AuthenticatedUser } from '../auth/auth.service';
import { InfrastructureAccessService } from '../infrastructure/infrastructure-access.service';
import { IpamAccessService } from '../ipam/ipam-access.service';
import { BulkAlertActionDto, ListAlertsQueryDto, ResolveAlertDto, SnoozeAlertDto, UpsertOperationalAlert } from './dto';
import { resolveAlertSnoozeUntil } from './alert-snooze';
import { KNOWN_ALERT_SOURCES } from './alert-sources';
import { AlertChange, AlertEvent, alertEvent, AlertEventRow } from './alert-events';
import { AUTO_RESOLUTION_REASON } from './alert-tracking';

type OperationalEvent = AlertEvent | { type: string; alertId?: undefined; siteId?: string | null; occurredAt: string };
type AlertStatus = 'OPEN' | 'ACKNOWLEDGED' | 'SNOOZED' | 'RESOLVED';
/** Fields of an open alert the reconciler compares with a candidate; only a difference is written (M4). */
const CANDIDATE_FIELDS = ['severity', 'siteId', 'entityType', 'entityId', 'title', 'detail', 'actionHref'] as const;
/** A change to these is pushed to clients as change `updated` (H4); detail/actionHref-only changes are stored silently. */
const VISIBLE_FIELDS = new Set<string>(['severity', 'siteId', 'entityType', 'entityId', 'title']);
const ACK_FROM: AlertStatus[] = ['OPEN', 'SNOOZED'];
const SNOOZE_FROM: AlertStatus[] = ['OPEN', 'ACKNOWLEDGED', 'SNOOZED'];
const RESOLVE_FROM: AlertStatus[] = ['OPEN', 'ACKNOWLEDGED', 'SNOOZED'];
/** Columns an alert event needs, plus the dedup key and status for reconciliation. */
const EVENT_SELECT = { id: true, dedupKey: true, siteId: true, source: true, severity: true, status: true, title: true, actionHref: true, entityType: true, entityId: true } as const;
type EventAlert = AlertEventRow & { dedupKey: string };
type ExistingAlert = Awaited<ReturnType<PrismaClient['operationalAlert']['create']>>;
const rank = (severity: string) => ALERT_SEVERITY_RANK[severity] ?? 99;
const entityLogger = new Logger('OperationalAlertAccess');
const loggedUnknownEntityTypes = new Set<string>();
/** M2: the alert moved to another state since the user loaded it (or the action does not apply to its state). */
export function alertStateConflict(status: string | undefined, action: string) {
  return new ConflictException({ code: 'ALERT_STATE_CHANGED', status: status ?? null, message: status ? `O alerta está ${status}; não é possível ${action}.` : 'O alerta mudou de estado.' });
}
export type AlertDevice = { id: string; name: string; managementIp: string | null };
export type BulkAlertItemResult = { id: string; ok: boolean; status?: string; code?: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID' | 'CONFLICT' | 'ERROR'; message?: string };
const OPERATOR_ROLES = ['ADMIN', 'NETWORK_OPERATOR', 'SYSTEMS_OPERATOR'];
const bulkLogger = new Logger('OperationalAlertBulk');
/** One item's failure as a per-item result, so the rest of the batch still runs. */
export function bulkAlertFailure(id: string, error: unknown): BulkAlertItemResult {
  if (error instanceof NotFoundException) return { id, ok: false, code: 'NOT_FOUND', message: 'Alerta não encontrado' };
  if (error instanceof ForbiddenException) return { id, ok: false, code: 'FORBIDDEN', message: error.message };
  if (error instanceof BadRequestException) return { id, ok: false, code: 'INVALID', message: error.message };
  if (error instanceof ConflictException) return { id, ok: false, code: 'CONFLICT', message: error.message };
  if (error instanceof HttpException) return { id, ok: false, code: 'ERROR', message: error.message };
  bulkLogger.error(`Bulk action failed for alert ${id}`, error instanceof Error ? error.stack : String(error));
  return { id, ok: false, code: 'ERROR', message: 'Erro inesperado ao processar este alerta.' };
}

@Injectable()
export class OperationsService implements OnModuleInit, OnModuleDestroy {
  private readonly events = new Subject<OperationalEvent>();
  private readonly channel = 'mgmt:operations:events';
  private publisher?: Redis;
  private subscriber?: Redis;
  private subscriptionEstablished = false;
  private publisherReady = false;
  private subscriberReady = false;
  private subscribeRetry?: NodeJS.Timeout;
  private subscribing?: Promise<void>;

  private get pubSubReady() {
    return this.publisherReady && this.subscriberReady;
  }

  private trackReadiness(client: Redis, role: 'publisher' | 'subscriber') {
    const setReady = (ready: boolean) => {
      if (role === 'publisher') this.publisherReady = ready;
      else this.subscriberReady = ready && this.subscriptionEstablished;
    };
    client.on('error', () => setReady(false));
    client.on('close', () => setReady(false));
    client.on('reconnecting', () => setReady(false));
    client.on('ready', () => setReady(true));
    // M1: a subscriber that never subscribed (Redis down at boot) subscribes as soon as it connects.
    if (role === 'subscriber') client.on('ready', () => void this.ensureSubscribed());
  }

  /**
   * Connects and subscribes the subscriber once; safe to call repeatedly. Until it succeeds, a timer retries every
   * 10 s (ioredis only re-subscribes channels that were subscribed before, so a failed first subscribe never recovers
   * on its own).
   */
  private async ensureSubscribed() {
    if (this.subscriptionEstablished || !this.subscriber) return;
    if (this.subscribing) return this.subscribing;
    const subscriber = this.subscriber;
    // The attempt can finish synchronously (e.g. status 'reconnecting': nothing to await), so it must not clear
    // `subscribing` itself: that would run before the assignment below and leave a settled promise in place forever.
    // The clear is chained instead (always a later microtask) and only drops this attempt.
    const attempt = (async () => {
      try {
        if (subscriber.status === 'wait' || subscriber.status === 'end' || subscriber.status === 'close') await subscriber.connect();
        if (subscriber.status !== 'ready') return;
        await subscriber.subscribe(this.channel);
        this.subscriptionEstablished = true;
        this.subscriberReady = subscriber.status === 'ready';
        if (this.subscribeRetry) { clearInterval(this.subscribeRetry); this.subscribeRetry = undefined; }
      } catch { this.subscriberReady = false; /* PostgreSQL remains the source of truth; clients poll until this works. */ }
    })();
    const pending: Promise<void> = attempt.finally(() => { if (this.subscribing === pending) this.subscribing = undefined; });
    this.subscribing = pending;
    return pending;
  }

  constructor(
    private readonly prisma: PrismaClient,
    private readonly access: InfrastructureAccessService,
    private readonly ipamAccess: IpamAccessService,
    private readonly audit: AuditService,
    @Optional() private readonly deliveries?: NotificationDeliveryService,
  ) {}

  async onModuleInit() {
    const options = { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false } as const;
    this.publisher = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', options);
    this.subscriber = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', options);
    this.trackReadiness(this.publisher, 'publisher');
    this.trackReadiness(this.subscriber, 'subscriber');
    this.subscriber.on('message', (_channel, value) => {
      try { this.events.next(JSON.parse(value) as OperationalEvent); } catch { /* ignore malformed external events */ }
    });
    // Connect independently: a publisher failure must not prevent the subscriber
    // from recovering and restoring cross-instance event delivery.
    void this.publisher.connect().catch(() => undefined);
    await this.ensureSubscribed();
    if (!this.subscriptionEstablished) {
      this.subscribeRetry = setInterval(() => void this.ensureSubscribed(), 10_000);
      this.subscribeRetry.unref?.();
    }
  }

  async onModuleDestroy() {
    if (this.subscribeRetry) clearInterval(this.subscribeRetry);
    this.events.complete();
    await Promise.allSettled([this.publisher?.quit(), this.subscriber?.quit()]);
  }

  private async publish(event: OperationalEvent) {
    if (this.publisher?.status === 'ready') {
      try {
        await this.publisher.publish(this.channel, JSON.stringify(event));
        this.publisherReady = true;
        // M1: without a working subscription the Redis copy never comes back to this instance, so deliver locally.
        if (!this.subscriberReady) this.events.next(event);
        return;
      } catch {
        this.publisherReady = false;
        /* local delivery below; heartbeat makes other instances poll until recovery */
      }
    }
    this.events.next(event);
  }

  private async canSeeSite(user: AuthenticatedUser, siteId: string | null) {
    if (!siteId || user.roles.includes('ADMIN')) return true;
    try { await this.access.assertSite(user, 'READ', siteId); return true; } catch { return false; }
  }

  private async visibleSiteIds(user: AuthenticatedUser) {
    if (user.roles.includes('ADMIN')) return (await this.prisma.site.findMany({ select: { id: true } })).map((site) => site.id);
    const sites = await this.prisma.site.findMany({ select: { id: true } });
    const visible = await Promise.all(sites.map(async ({ id }) => await this.canSeeSite(user, id) ? id : null));
    return visible.filter((id): id is string => Boolean(id));
  }
  private async canSeeAlert(user: AuthenticatedUser, alert: { siteId: string | null; entityType: string | null; entityId: string | null }): Promise<boolean> {
    if (!alert.siteId) return !alert.entityType || user.roles.includes('ADMIN');
    if (!await this.canSeeSite(user, alert.siteId)) return false;
    if (!alert.entityType || !alert.entityId) return true;
    try {
      if (alert.entityType === 'Device') await this.access.assertDevice(user, 'READ', alert.entityId);
      else if (alert.entityType === 'DeviceInterface') await this.access.assertInterface(user, 'READ', alert.entityId);
      else if (alert.entityType === 'DiscoveryJob') {
        const item = await this.prisma.discoveryJob.findUnique({ where: { id: alert.entityId }, select: { subnetId: true } });
        if (!item) return false; await this.ipamAccess.assertSubnet(user, 'READ', item.subnetId);
      } else if (alert.entityType === 'SnmpJob') {
        const item = await this.prisma.snmpJob.findUnique({ where: { id: alert.entityId }, select: { deviceId: true } });
        if (!item) return false; await this.access.assertDevice(user, 'READ', item.deviceId);
      } else if (alert.entityType === 'SnmpDrift') {
        const item = await this.prisma.snmpDrift.findUnique({ where: { id: alert.entityId }, select: { deviceId: true } });
        if (!item) return false; await this.access.assertDevice(user, 'READ', item.deviceId);
      } else if (alert.entityType === 'SnmpTrapEvent') {
        const item = await this.prisma.snmpTrapEvent.findUnique({ where: { id: alert.entityId }, select: { deviceId: true } });
        if (!item) return false; if (item.deviceId) await this.access.assertDevice(user, 'READ', item.deviceId);
      } else if (alert.entityType === 'InventoryFinding') {
        const finding = await this.prisma.inventoryFinding.findUnique({ where: { id: alert.entityId }, select: { siteId: true, entityType: true, entityId: true } });
        if (!finding) return false; return this.canSeeAlert(user, finding);
      } else if (alert.entityType === 'Subnet') await this.ipamAccess.assertSubnet(user, 'READ', alert.entityId);
      else if (alert.entityType === 'Rack') await this.access.assertRack(user, 'READ', alert.entityId);
      else if (alert.entityType === 'NetAppIntegration') { /* site-scoped (entityId is the site): canSeeSite above decides */ }
      else {
        // An entity type this check does not know fails closed: ADMIN only, like TRAP_SOURCE_AMBIGUOUS_ENTITY. A site
        // grant alone must not reveal an entity whose own access rule is unknown. Logged once per type so the next
        // new producer gets a proper branch.
        if (!loggedUnknownEntityTypes.has(alert.entityType)) {
          loggedUnknownEntityTypes.add(alert.entityType);
          entityLogger.warn(`Alert entityType "${alert.entityType}" has no specific access check; shown to ADMIN only`);
        }
        return user.roles.includes('ADMIN');
      }
      return true;
    } catch { return false; }
  }
  private async filterVisibleAlerts<T extends { siteId: string | null; entityType: string | null; entityId: string | null }>(user: AuthenticatedUser, items: T[]) {
    if (user.roles.includes('ADMIN')) return items;
    const visible: T[] = [];
    for (const item of items) if (await this.canSeeAlert(user, item)) visible.push(item);
    return visible;
  }
  private async applyAlertPolicies<T extends { source: string; siteId: string | null; severity: string }>(items: T[], now = new Date()) {
    if (!items.length) return items;
    const [rules, windows] = await Promise.all([
      this.prisma.alertRule.findMany({ where: { enabled: true }, select: { source: true, siteId: true, minSeverity: true } }),
      this.prisma.maintenanceWindow.findMany({ where: { startsAt: { lte: now }, endsAt: { gt: now } }, select: { siteId: true } }),
    ]);
    return items.filter((item) => alertPolicyDecision(rules, windows, item) === 'SHOWN');
  }
  private async canOperateSite(user: AuthenticatedUser, siteId: string) {
    if (user.roles.includes('ADMIN')) return true;
    try {
      const effective = await this.access.effectiveAccess(user, siteId);
      return [effective.infrastructure.site, ...effective.infrastructure.buildings.map((item) => item.actions), ...effective.infrastructure.rooms.map((item) => item.actions)]
        .some((actions) => actions.some((action) => action === 'CREATE' || action === 'UPDATE' || action === 'DELETE'));
    } catch { return false; }
  }

  async list(user: AuthenticatedUser, query: ListAlertsQueryDto = {}) {
    const page = Math.max(Number(query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(query.pageSize) || 25, 1), 100);
    const siteIds = await this.visibleSiteIds(user);
    if (query.siteId && !siteIds.includes(query.siteId) && !user.roles.includes('ADMIN')) throw new NotFoundException('Site não encontrado');
    const where = {
      AND: [
        query.siteId ? { siteId: query.siteId } : { OR: [{ siteId: null }, { siteId: { in: siteIds } }] },
        ...(query.status ? [{ status: query.status }] : [{ status: { not: 'RESOLVED' as const } }]),
        ...(query.severity ? [{ severity: query.severity }] : []),
        ...(query.source ? [{ source: query.source }] : []),
        ...(query.search ? [{ OR: [{ title: { contains: query.search, mode: 'insensitive' as const } }, { detail: { contains: query.search, mode: 'insensitive' as const } }] }] : []),
      ],
    };
    const candidates = await this.prisma.operationalAlert.findMany({ where, orderBy: [{ severity: 'asc' }, { lastOccurredAt: 'desc' }], include: { site: { select: { id: true, name: true } }, userStates: { where: { userId: user.id }, select: { readAt: true } } } });
    const visible = await this.applyAlertPolicies(await this.filterVisibleAlerts(user, candidates));
    const items = visible.slice((page - 1) * pageSize, page * pageSize);
    const devices = await this.relatedDevices(items);
    return { items: items.map(({ userStates, ...item }) => { const device = devices.get(item.id) ?? null; return { ...item, relatedDeviceId: device?.id ?? null, device, readAt: userStates[0]?.readAt ?? null }; }), total: visible.length, page, pageSize };
  }

  /**
   * The device each alert is about: the entity itself, or the device that owns the SNMP job, drift,
   * trap or interface. Keyed by alert id; alerts with no device are left out.
   */
  private async relatedDevices(items: Array<{ id: string; entityType: string | null; entityId: string | null }>) {
    const ids = (type: string) => items.filter((item) => item.entityType === type && item.entityId).map((item) => item.entityId!);
    const lookup = <T,>(list: string[], query: () => Promise<T[]>) => (list.length ? query() : Promise.resolve([] as T[]));
    const [jobs, drifts, traps, interfaces] = await Promise.all([
      lookup(ids('SnmpJob'), () => this.prisma.snmpJob.findMany({ where: { id: { in: ids('SnmpJob') } }, select: { id: true, deviceId: true } })),
      lookup(ids('SnmpDrift'), () => this.prisma.snmpDrift.findMany({ where: { id: { in: ids('SnmpDrift') } }, select: { id: true, deviceId: true } })),
      lookup(ids('SnmpTrapEvent'), () => this.prisma.snmpTrapEvent.findMany({ where: { id: { in: ids('SnmpTrapEvent') } }, select: { id: true, deviceId: true } })),
      lookup(ids('DeviceInterface'), () => this.prisma.deviceInterface.findMany({ where: { id: { in: ids('DeviceInterface') } }, select: { id: true, deviceId: true } })),
    ]);
    const owners = new Map<string, string | null>([...jobs, ...drifts, ...traps, ...interfaces].map((item) => [item.id, item.deviceId] as const));
    const deviceIdByAlert = new Map<string, string>();
    for (const item of items) {
      const deviceId = item.entityType === 'Device' ? item.entityId : owners.get(item.entityId ?? '') ?? null;
      if (deviceId) deviceIdByAlert.set(item.id, deviceId);
    }
    const deviceIds = [...new Set(deviceIdByAlert.values())];
    const devices = deviceIds.length ? await this.prisma.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, name: true, managementIp: true } }) : [];
    const byId = new Map(devices.map((device) => [device.id, device] as const));
    const result = new Map<string, AlertDevice>();
    // A deleted device still keeps its id, so the alert can say which device it was about.
    for (const [alertId, deviceId] of deviceIdByAlert) result.set(alertId, byId.get(deviceId) ?? { id: deviceId, name: '', managementIp: null });
    return result;
  }

  /** One alert with its device, who acted on it, and its audit history (newest first, at most 50 entries). */
  async detail(user: AuthenticatedUser, id: string) {
    const alert = await this.prisma.operationalAlert.findUnique({ where: { id }, include: {
      site: { select: { id: true, name: true } },
      acknowledgedBy: { select: { id: true, username: true, displayName: true } },
      resolvedBy: { select: { id: true, username: true, displayName: true } },
    } });
    if (!alert || !await this.canSeeAlert(user, alert)) throw new NotFoundException('Alerta não encontrado');
    const [devices, history, canAct] = await Promise.all([
      this.relatedDevices([alert]),
      this.prisma.auditLog.findMany({ where: { entityType: 'OperationalAlert', entityId: id }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, action: true, metadata: true, createdAt: true, user: { select: { id: true, username: true, displayName: true } } } }),
      this.canAct(user, alert.siteId),
    ]);
    const device = devices.get(alert.id) ?? null;
    return { ...alert, relatedDeviceId: device?.id ?? null, device, canAct, history };
  }

  /** Whether the user may acknowledge, snooze or resolve alerts of this Site (global alerts: ADMIN only). */
  private async canAct(user: AuthenticatedUser, siteId: string | null) {
    if (!user.roles.some((role) => OPERATOR_ROLES.includes(role))) return false;
    if (!siteId) return user.roles.includes('ADMIN');
    return this.canOperateSite(user, siteId);
  }

  /** Event types for alert rules: the known producers plus any other source already stored. */
  async sources() {
    const stored = await this.prisma.operationalAlert.findMany({ distinct: ['source'], select: { source: true } });
    return { items: [...new Set([...KNOWN_ALERT_SOURCES, ...stored.map((item) => item.source)])] };
  }

  async summary(user: AuthenticatedUser, siteId?: string) {
    const siteIds = await this.visibleSiteIds(user);
    if (siteId && !siteIds.includes(siteId) && !user.roles.includes('ADMIN')) throw new NotFoundException('Site não encontrado');
    const where = { AND: [siteId ? { siteId } : { OR: [{ siteId: null }, { siteId: { in: siteIds } }] }, { status: { not: 'RESOLVED' as const } }] };
    const candidates = await this.prisma.operationalAlert.findMany({ where, include: { userStates: { where: { userId: user.id }, select: { readAt: true } } } });
    const visible = await this.applyAlertPolicies(await this.filterVisibleAlerts(user, candidates));
    const counts = new Map<string, { status: string; severity: string; _count: { _all: number } }>();
    for (const item of visible) { const key = `${item.status}:${item.severity}`; const group = counts.get(key) ?? { status: item.status, severity: item.severity, _count: { _all: 0 } }; group._count._all += 1; counts.set(key, group); }
    return { total: visible.length, unread: visible.filter((item) => !item.userStates[0]?.readAt).length, groups: [...counts.values()] };
  }

  /** Active and upcoming maintenance windows (global plus visible Sites) for the Alertas header. */
  async maintenanceSummary(user: AuthenticatedUser, siteId?: string, days?: number | string) {
    const horizonDays = Math.min(Math.max(Math.trunc(Number(days ?? 7)) || 7, 1), 90);
    const siteIds = await this.visibleSiteIds(user);
    if (siteId && !siteIds.includes(siteId)) throw new NotFoundException('Site não encontrado');
    const now = new Date();
    const horizon = new Date(now.getTime() + horizonDays * 24 * 60 * 60 * 1000);
    const scope = siteId ? { OR: [{ siteId: null }, { siteId }] } : { OR: [{ siteId: null }, { siteId: { in: siteIds } }] };
    const select = { id: true, name: true, reason: true, siteId: true, startsAt: true, endsAt: true, site: { select: { id: true, name: true } } } as const;
    const [active, upcoming, upcomingTotal] = await Promise.all([
      this.prisma.maintenanceWindow.findMany({ where: { AND: [scope, { startsAt: { lte: now } }, { endsAt: { gt: now } }] }, orderBy: { endsAt: 'asc' }, take: 50, select }),
      this.prisma.maintenanceWindow.findMany({ where: { AND: [scope, { startsAt: { gt: now, lte: horizon } }] }, orderBy: { startsAt: 'asc' }, take: 50, select }),
      this.prisma.maintenanceWindow.count({ where: { AND: [scope, { startsAt: { gt: now, lte: horizon } }] } }),
    ]);
    return {
      generatedAt: now.toISOString(),
      horizonDays,
      counts: { active: active.length, upcoming: upcomingTotal },
      nextStartsAt: upcoming[0]?.startsAt ?? null,
      active,
      upcoming,
      criticalAlertsUnaffected: true,
    };
  }

  /** Publishes alert events; each alert's device is looked up once per batch for the link path (AF-F7). */
  private async publishAlertEvents(items: Array<{ row: AlertEventRow; change: AlertChange; previousSeverity?: string }>, at = new Date()) {
    if (!items.length) return;
    let devices = new Map<string, AlertDevice>();
    try { devices = await this.relatedDevices(items.map((item) => item.row)); } catch { /* the link falls back to the alert's own path */ }
    for (const item of items) await this.publish(alertEvent(item.row, item.change, at, devices.get(item.row.id)?.id ?? null, item.previousSeverity));
  }

  /**
   * Creates, repeats or reopens one alert. `known` is the row the caller already loaded (null: none exists).
   * Reopen (L3): a new episode, so firstOccurredAt and the count restart, read state is cleared and the reopen is audited.
   * A repeat of an open alert bumps the count without clearing read state (only escalation does, H4).
   */
  async upsert(input: UpsertOperationalAlert, known?: ExistingAlert | null, options: { quiet?: boolean } = {}): Promise<ExistingAlert> {
    const notify = (alert: ExistingAlert, at: Date) => { if (!options.quiet) void this.deliveries?.alertOpened(alert, at); };
    const now = new Date();
    const { occurredAt, ...fields } = input;
    const existing = known !== undefined ? known : await this.prisma.operationalAlert.findUnique({ where: { dedupKey: input.dedupKey } });
    if (!existing) {
      let created: ExistingAlert;
      try {
        created = await this.prisma.operationalAlert.create({ data: { ...fields, status: 'OPEN', firstOccurredAt: now, lastOccurredAt: occurredAt ?? now } });
      } catch (error) {
        // Another instance created the same dedup key first: treat it as a repeat of that alert.
        if ((error as { code?: string })?.code === 'P2002' && known !== undefined) return this.upsert(input, undefined, options);
        throw error;
      }
      await this.publishAlertEvents([{ row: created, change: 'opened' }], now);
      notify(created, now);
      return created;
    }
    if (existing.status === 'RESOLVED') {
      const reopened = await this.prisma.operationalAlert.update({ where: { id: existing.id }, data: {
        ...fields, status: 'OPEN', firstOccurredAt: now, lastOccurredAt: occurredAt ?? now, occurrenceCount: input.occurrenceCount ?? 1,
        acknowledgedAt: null, acknowledgedById: null, snoozedUntil: null, snoozeReason: null,
        resolvedAt: null, resolvedById: null, resolutionReason: null, resolutionKind: null, clearedAt: null,
      } });
      await this.prisma.operationalAlertUserState.updateMany({ where: { alertId: existing.id }, data: { readAt: null } });
      await this.audit.record({ action: 'OPERATIONAL_ALERT_REOPENED', entityType: 'OperationalAlert', entityId: existing.id, metadata: {
        previousResolvedAt: existing.resolvedAt, previousResolutionKind: existing.resolutionKind ?? null, previousFirstOccurredAt: existing.firstOccurredAt, previousOccurrenceCount: existing.occurrenceCount,
      } });
      await this.publishAlertEvents([{ row: reopened, change: 'reopened', previousSeverity: existing.severity }], now);
      notify(reopened, now);
      return reopened;
    }
    // Same rule as refreshOpen (L2): escalation to CRITICAL wakes an acknowledged or snoozed alert.
    const escalated = rank(input.severity) < rank(existing.severity);
    const wakes = escalated && input.severity === 'CRITICAL' && existing.status !== 'OPEN';
    const updated = await this.prisma.operationalAlert.update({ where: { id: existing.id }, data: {
      ...fields, occurrenceCount: input.occurrenceCount ?? { increment: 1 }, lastOccurredAt: occurredAt ?? now,
      ...(wakes ? { status: 'OPEN' as const, acknowledgedAt: null, acknowledgedById: null, snoozedUntil: null, snoozeReason: null } : {}),
    } });
    if (escalated) await this.prisma.operationalAlertUserState.updateMany({ where: { alertId: existing.id }, data: { readAt: null } });
    const visible = wakes || updated.severity !== existing.severity || updated.title !== existing.title;
    await this.publishAlertEvents([{ row: updated, change: visible ? 'updated' : 'repeated', previousSeverity: existing.severity }], now);
    // An escalation is posted again at its new severity, unless someone is already handling it (ack/snooze) below CRITICAL.
    if (escalated && (existing.status === 'OPEN' || wakes)) notify(updated, now);
    return updated;
  }

  /**
   * An open alert seen again by the reconciler (PB-2/M4). Only fields that differ are written; nothing is written or
   * published when nothing changed. lastOccurredAt moves only with a new occurrence or a severity/title change, never
   * on every pass. Escalation clears read state (H4); escalation to CRITICAL wakes an acknowledged or snoozed alert (L2).
   */
  private async refreshOpen(existing: ExistingAlert, candidate: UpsertOperationalAlert, now: Date, quiet = false) {
    const data: Record<string, unknown> = {};
    const changed = new Set<string>();
    for (const field of CANDIDATE_FIELDS) {
      const next = candidate[field];
      if (next === undefined) continue;
      if ((existing[field] ?? null) !== (next ?? null)) { data[field] = next; changed.add(field); }
    }
    const countChanged = candidate.occurrenceCount !== undefined && candidate.occurrenceCount !== existing.occurrenceCount;
    if (countChanged) data.occurrenceCount = candidate.occurrenceCount;
    if (!changed.size && !countChanged) return 'unchanged' as const;
    if (changed.has('severity') || changed.has('title') || countChanged) {
      if (!candidate.occurredAt) data.lastOccurredAt = now;
      else if (candidate.occurredAt > existing.lastOccurredAt) data.lastOccurredAt = candidate.occurredAt;
    }
    const escalated = changed.has('severity') && rank(candidate.severity) < rank(existing.severity);
    const wakes = escalated && candidate.severity === 'CRITICAL' && existing.status !== 'OPEN';
    if (wakes) Object.assign(data, { status: 'OPEN', acknowledgedAt: null, acknowledgedById: null, snoozedUntil: null, snoozeReason: null });
    const result = await this.prisma.operationalAlert.updateMany({ where: { id: existing.id, status: { not: 'RESOLVED' } }, data });
    if (!result.count) return 'unchanged' as const; // resolved by a user meanwhile: their resolve wins
    if (escalated) await this.prisma.operationalAlertUserState.updateMany({ where: { alertId: existing.id }, data: { readAt: null } });
    const row = { ...existing, ...data } as ExistingAlert;
    if (wakes || [...changed].some((field) => VISIBLE_FIELDS.has(field))) await this.publishAlertEvents([{ row, change: 'updated', previousSeverity: existing.severity }], now);
    else if (countChanged && candidate.occurrenceCount! > existing.occurrenceCount) await this.publishAlertEvents([{ row, change: 'repeated' }], now);
    // An escalation is posted again at its new severity, unless someone is already handling it (ack/snooze) below CRITICAL.
    if (!quiet && escalated && (existing.status === 'OPEN' || wakes)) void this.deliveries?.alertOpened(row, (data.lastOccurredAt as Date | undefined) ?? now);
    return 'changed' as const;
  }

  /**
   * Brings one source's alerts in line with its current candidates.
   * - A manually resolved alert stays resolved while its condition persists (H2). It reopens only when the condition
   *   cleared since (clearedAt) or the candidate reports an occurrence newer than the resolve (occurredAt).
   * - resolveKeys: dedup keys whose condition is known to be cleared (e.g. an SNMP recovery trap). They resolve even when
   *   a capped candidate list turns resolveMissing off.
   * - stillActiveKeys: keys whose condition is active but were left out of `candidates` by a cap (M5); they are neither
   *   resolved nor updated, so a cap never stops the other alerts of the source from auto-resolving.
   * - quietKeys: keys whose open/reopen/escalation in this pass must not post to Teams or e-mail (the in-app event is
   *   still published), e.g. a trap group alert that only replaces per-trap alerts already posted before the regroup.
   * Auto-resolve is recorded as resolutionKind AUTO and audited (L4); it never posts to Teams or e-mail.
   */
  async reconcileSource(source: string, candidates: UpsertOperationalAlert[], scopeSiteId?: string, resolveMissing = true, resolveKeys: string[] = [], stillActiveKeys: string[] = [], quietKeys: string[] = []) {
    const now = new Date();
    const activeKeys = new Set(candidates.map((candidate) => candidate.dedupKey));
    const quiet = new Set(quietKeys);
    let held = 0;
    for (const candidate of candidates) {
      const silent = quiet.has(candidate.dedupKey);
      const existing = await this.prisma.operationalAlert.findUnique({ where: { dedupKey: candidate.dedupKey } });
      if (!existing) await this.upsert(candidate, null, { quiet: silent });
      else if (existing.status === 'RESOLVED') {
        const recurred = existing.resolutionKind !== 'MANUAL' || existing.clearedAt != null
          || (candidate.occurredAt != null && existing.resolvedAt != null && candidate.occurredAt > existing.resolvedAt);
        if (recurred) await this.upsert(candidate, existing, { quiet: silent }); else held += 1;
      } else await this.refreshOpen(existing, candidate, now, silent);
    }
    const keep = new Set([...activeKeys, ...stillActiveKeys]);
    const cleared = resolveKeys.filter((key) => !keep.has(key));
    const scope = scopeSiteId ? { siteId: scopeSiteId } : {};
    const stale = resolveMissing
      ? (await this.prisma.operationalAlert.findMany({ where: { source, status: { not: 'RESOLVED' }, ...scope }, select: EVENT_SELECT })).filter((alert) => !keep.has(alert.dedupKey))
      : cleared.length ? await this.findOpenByKeys(source, cleared, scopeSiteId) : [];
    const resolved = await this.autoResolve(source, stale);
    await this.markConditionCleared(source, scope, resolveMissing ? { keep } : { cleared }, now);
    return { active: candidates.length, resolved: resolved.length, held };
  }

  /** Resolves alerts whose condition is gone (resolutionKind AUTO), audits each and publishes `resolved`. */
  private async autoResolve(source: string, stale: EventAlert[]) {
    if (!stale.length) return [];
    const now = new Date();
    const resolved: EventAlert[] = [];
    for (let i = 0; i < stale.length; i += 1000) {
      const batch = stale.slice(i, i + 1000);
      const ids = batch.map(({ id }) => id);
      const result = await this.prisma.operationalAlert.updateMany({ where: { id: { in: ids }, status: { not: 'RESOLVED' } }, data: {
        status: 'RESOLVED', resolvedAt: now, resolvedById: null, resolutionKind: 'AUTO', resolutionReason: AUTO_RESOLUTION_REASON, clearedAt: null, snoozedUntil: null, snoozeReason: null,
      } });
      if (result.count === batch.length) { resolved.push(...batch); continue; }
      // Some were resolved by a user in between: audit and publish only the rows this pass resolved.
      const mine = new Set((await this.prisma.operationalAlert.findMany({ where: { id: { in: ids }, resolutionKind: 'AUTO', resolvedAt: now }, select: { id: true } })).map(({ id }) => id));
      resolved.push(...batch.filter(({ id }) => mine.has(id)));
    }
    await this.audit.recordMany(resolved.map((alert) => ({ action: 'OPERATIONAL_ALERT_AUTO_RESOLVED', entityType: 'OperationalAlert', entityId: alert.id, metadata: { source, previousStatus: alert.status, reason: AUTO_RESOLUTION_REASON } })));
    await this.publishAlertEvents(resolved.map((alert) => ({ row: { ...alert, status: 'RESOLVED' }, change: 'resolved' as const })), now);
    return resolved;
  }

  /** Manually resolved alerts whose condition is gone get clearedAt, so the next occurrence reopens them (H2). */
  private async markConditionCleared(source: string, scope: { siteId?: string }, gone: { keep: Set<string> } | { cleared: string[] }, now: Date) {
    const where = { source, status: 'RESOLVED' as const, resolutionKind: 'MANUAL' as const, clearedAt: null, ...scope };
    if ('keep' in gone) {
      const held = await this.prisma.operationalAlert.findMany({ where, select: { id: true, dedupKey: true } });
      const ids = held.filter((alert) => !gone.keep.has(alert.dedupKey)).map(({ id }) => id);
      for (let i = 0; i < ids.length; i += 1000) await this.prisma.operationalAlert.updateMany({ where: { id: { in: ids.slice(i, i + 1000) }, clearedAt: null }, data: { clearedAt: now } });
    } else {
      for (let i = 0; i < gone.cleared.length; i += 1000) await this.prisma.operationalAlert.updateMany({ where: { ...where, dedupKey: { in: gone.cleared.slice(i, i + 1000) } }, data: { clearedAt: now } });
    }
  }

  /** Open alerts of a source with one of the given dedup keys, queried in batches of 1,000 keys. */
  private async findOpenByKeys(source: string, keys: string[], scopeSiteId?: string) {
    const found: EventAlert[] = [];
    for (let i = 0; i < keys.length; i += 1000) found.push(...await this.prisma.operationalAlert.findMany({ where: { source, status: { not: 'RESOLVED' }, ...(scopeSiteId ? { siteId: scopeSiteId } : {}), dedupKey: { in: keys.slice(i, i + 1000) } }, select: EVENT_SELECT }));
    return found;
  }

  /** M2: each expired snooze reopens only if it is still snoozed and still expired when written (no race with a re-snooze or resolve). */
  async reopenExpiredSnoozes(now = new Date()) {
    const expired = await this.prisma.operationalAlert.findMany({ where: { status: 'SNOOZED', snoozedUntil: { lte: now } }, select: EVENT_SELECT });
    const reopened: EventAlert[] = [];
    for (const alert of expired) {
      const result = await this.prisma.operationalAlert.updateMany({ where: { id: alert.id, status: 'SNOOZED', snoozedUntil: { lte: now } }, data: { status: 'OPEN', snoozedUntil: null, snoozeReason: null, acknowledgedAt: null, acknowledgedById: null } });
      if (result.count) reopened.push({ ...alert, status: 'OPEN' });
    }
    await this.publishAlertEvents(reopened.map((row) => ({ row, change: 'updated' as const })), now);
    return { reopened: reopened.length };
  }

  private async mutable(user: AuthenticatedUser, id: string) {
    const alert = await this.prisma.operationalAlert.findUnique({ where: { id } });
    if (!alert || !await this.canSeeAlert(user, alert)) throw new NotFoundException('Alerta não encontrado');
    if (!alert.siteId && !user.roles.includes('ADMIN')) throw new ForbiddenException('Apenas ADMIN pode alterar alertas globais');
    if (alert.siteId && !await this.canOperateSite(user, alert.siteId)) throw new ForbiddenException('Não tens permissão operacional neste Site');
    return alert;
  }

  /**
   * M2: a workflow action applies only from the given states, checked in the same write (a concurrent resolve or
   * acknowledge can no longer be overwritten). Otherwise 409 ALERT_STATE_CHANGED with the alert's current status.
   */
  private async transition(id: string, from: AlertStatus[], data: Record<string, unknown>, action: string) {
    const result = await this.prisma.operationalAlert.updateMany({ where: { id, status: { in: from } }, data });
    const alert = await this.prisma.operationalAlert.findUnique({ where: { id } });
    if (!alert) throw new NotFoundException('Alerta não encontrado');
    if (!result.count) throw alertStateConflict(alert.status, action);
    return alert;
  }

  async acknowledge(user: AuthenticatedUser, id: string) {
    const current = await this.mutable(user, id); const now = new Date();
    if (!ACK_FROM.includes(current.status as AlertStatus)) throw alertStateConflict(current.status, 'reconhecer');
    const alert = await this.transition(id, ACK_FROM, { status: 'ACKNOWLEDGED', acknowledgedAt: now, acknowledgedById: user.id, snoozedUntil: null, snoozeReason: null }, 'reconhecer');
    await this.audit.record({ userId: user.id, action: 'OPERATIONAL_ALERT_ACKNOWLEDGED', entityType: 'OperationalAlert', entityId: id });
    await this.publishAlertEvents([{ row: alert, change: 'updated' }], now); return alert;
  }

  async snooze(user: AuthenticatedUser, id: string, dto: SnoozeAlertDto) {
    return this.applySnooze(user, id, resolveAlertSnoozeUntil(dto), dto.reason);
  }

  private async applySnooze(user: AuthenticatedUser, id: string, until: Date, reason?: string) {
    const current = await this.mutable(user, id);
    if (!SNOOZE_FROM.includes(current.status as AlertStatus)) throw alertStateConflict(current.status, 'adiar');
    const alert = await this.transition(id, SNOOZE_FROM, { status: 'SNOOZED', snoozedUntil: until, snoozeReason: reason ?? null }, 'adiar');
    await this.audit.record({ userId: user.id, action: 'OPERATIONAL_ALERT_SNOOZED', entityType: 'OperationalAlert', entityId: id, metadata: { until, reason } });
    await this.publishAlertEvents([{ row: alert, change: 'updated' }]); return alert;
  }

  /** A manual resolve (resolutionKind MANUAL) holds until the condition clears or recurs (H2). */
  async resolve(user: AuthenticatedUser, id: string, dto: ResolveAlertDto) {
    const current = await this.mutable(user, id); const now = new Date();
    if (!RESOLVE_FROM.includes(current.status as AlertStatus)) throw alertStateConflict(current.status, 'resolver');
    const alert = await this.transition(id, RESOLVE_FROM, { status: 'RESOLVED', resolvedAt: now, resolvedById: user.id, resolutionReason: dto.reason ?? null, resolutionKind: 'MANUAL', clearedAt: null, snoozedUntil: null, snoozeReason: null }, 'resolver');
    await this.audit.record({ userId: user.id, action: 'OPERATIONAL_ALERT_RESOLVED', entityType: 'OperationalAlert', entityId: id, metadata: { reason: dto.reason } });
    await this.publishAlertEvents([{ row: alert, change: 'resolved' }], now); return alert;
  }

  /**
   * ACKNOWLEDGE, SNOOZE or RESOLVE up to 200 alerts. Each one is checked and reported on its own
   * (same rules as the single-alert routes); one failure does not stop the rest.
   */
  async bulk(user: AuthenticatedUser, dto: BulkAlertActionDto) {
    if (dto.action !== 'SNOOZE' && (dto.until !== undefined || dto.durationHours !== undefined)) throw new BadRequestException({ code: 'BULK_FIELDS_INVALID', message: 'until/durationHours só se aplicam a SNOOZE.' });
    if (dto.action === 'ACKNOWLEDGE' && dto.reason !== undefined) throw new BadRequestException({ code: 'BULK_FIELDS_INVALID', message: 'reason só se aplica a SNOOZE e RESOLVE.' });
    const until = dto.action === 'SNOOZE' ? resolveAlertSnoozeUntil(dto) : undefined;
    const results: BulkAlertItemResult[] = [];
    for (const id of dto.ids) {
      try {
        const updated = dto.action === 'ACKNOWLEDGE' ? await this.acknowledge(user, id)
          : dto.action === 'SNOOZE' ? await this.applySnooze(user, id, until!, dto.reason)
          : await this.resolve(user, id, { reason: dto.reason });
        results.push({ id, ok: true, status: updated.status });
      } catch (error) { results.push(bulkAlertFailure(id, error)); }
    }
    const succeeded = results.filter((item) => item.ok).length;
    return { action: dto.action, results, succeeded, failed: results.length - succeeded, ...(until ? { snoozedUntil: until.toISOString() } : {}) };
  }

  async readAll(user: AuthenticatedUser) {
    const siteIds = await this.visibleSiteIds(user);
    const candidates = await this.prisma.operationalAlert.findMany({ where: { OR: [{ siteId: null }, { siteId: { in: siteIds } }], status: { not: 'RESOLVED' } }, select: { id: true, siteId: true, entityType: true, entityId: true } });
    const items = await this.filterVisibleAlerts(user, candidates);
    if (!items.length) return { updated: 0 };
    const now = new Date();
    await this.prisma.operationalAlertUserState.createMany({ data: items.map((item) => ({ alertId: item.id, userId: user.id, readAt: now })), skipDuplicates: true });
    await this.prisma.operationalAlertUserState.updateMany({ where: { userId: user.id, alertId: { in: items.map((item) => item.id) } }, data: { readAt: now } });
    return { updated: items.length };
  }

  /** Marks one visible alert as read for this user (AF-F5: the top bar shows per-user read state). */
  async markRead(user: AuthenticatedUser, id: string) {
    const alert = await this.prisma.operationalAlert.findUnique({ where: { id }, select: { id: true, siteId: true, entityType: true, entityId: true } });
    if (!alert || !await this.canSeeAlert(user, alert)) throw new NotFoundException('Alerta não encontrado');
    const now = new Date();
    await this.prisma.operationalAlertUserState.upsert({ where: { alertId_userId: { alertId: id, userId: user.id } }, create: { alertId: id, userId: user.id, readAt: now }, update: { readAt: now } });
    return { id, readAt: now };
  }

  stream(user: AuthenticatedUser): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      let closed = false;
      void this.summary(user).then((data) => { if (!closed) subscriber.next({ type: 'snapshot', data }); }).catch((error) => subscriber.error(error));
      const subscription = this.events.subscribe((event) => {
        void (event.alertId ? this.prisma.operationalAlert.findUnique({ where: { id: event.alertId } }).then((alert) => alert ? this.canSeeAlert(user, alert) : false) : this.canSeeSite(user, event.siteId ?? null)).then((allowed) => { if (allowed && !closed) subscriber.next({ type: event.type, data: event }); });
      });
      const heartbeat = setInterval(() => subscriber.next({ type: 'heartbeat', data: { at: new Date().toISOString(), pubSubAvailable: this.pubSubReady } }), 15_000);
      return () => { closed = true; clearInterval(heartbeat); subscription.unsubscribe(); };
    });
  }
}
