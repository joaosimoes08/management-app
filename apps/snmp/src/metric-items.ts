import * as snmp from 'net-snmp';
import { Prisma, PrismaClient } from '@simoes/database';
import { get } from './client';
import { log, publicErrorCode } from './log';

/**
 * Metrics templates MVP: polls the enabled, due template items of one device inside the existing SNMP poll (same
 * session, credentials, lock and cadence), and keeps raw history, hourly/daily trends and retention. Best effort like
 * health and endpoints: nothing here can fail the standard poll.
 */

type Session = ReturnType<typeof snmp.createSession>;
type GetFn = (session: Session, oids: string[]) => Promise<any[]>;
export type MetricOutcome = 'OK' | 'TIMEOUT' | 'NO_SUCH_OBJECT' | 'INVALID_VALUE' | 'COUNTER_RESET' | 'ERROR';
export type PolledInterface = { ifIndex: number; name?: string; description?: string; adminUp?: boolean };
export type DueItem = { id: string; oid: string; perInterface: boolean; valueType: 'GAUGE' | 'COUNTER'; scale: number; intervalMinutes: number; lastPolledAt: Date | null };
export type PreviousInstance = { lastRaw: string | null; lastObservedAt: Date; lastOkAt: Date | null };
export type MetricReading = { itemId: string; instance: string; label: string | null; adminUp: boolean | null; outcome: MetricOutcome; value: number | null; raw: string | null };

/** OIDs per SNMP GET request. Kept small so one request stays well under a typical PDU size. */
export const METRIC_GET_BATCH = 32;
export const METRIC_INSTANCES_PER_ITEM = 128;
/** An item is due when its interval has (almost) passed: 30 s slack so a 5-min item on a 5-min poll is never skipped. */
export const METRIC_DUE_SLACK_MS = 30_000;
export const HOURLY_TREND_RETENTION_DAYS = 90;
export const DAILY_TREND_RETENTION_DAYS = 730;
/** Hours of raw samples re-aggregated on every rollup pass (idempotent upsert), so a missed pass heals itself. */
export const ROLLUP_LOOKBACK_HOURS = 72;
const TWO_32 = 2n ** 32n;

export function isDue(item: Pick<DueItem, 'intervalMinutes' | 'lastPolledAt'>, now: Date) {
  return !item.lastPolledAt || now.getTime() - item.lastPolledAt.getTime() >= item.intervalMinutes * 60_000 - METRIC_DUE_SLACK_MS;
}

/** The OIDs one item reads: itself for scalars, column.ifIndex for each discovered interface (bounded). */
export function itemTargets(item: Pick<DueItem, 'oid' | 'perInterface'>, interfaces: PolledInterface[]) {
  if (!item.perInterface) return [{ oid: item.oid, instance: '', label: null as string | null, adminUp: null as boolean | null }];
  return interfaces.slice(0, METRIC_INSTANCES_PER_ITEM).map((row) => ({ oid: `${item.oid}.${row.ifIndex}`, instance: String(row.ifIndex), label: row.name || row.description || null, adminUp: row.adminUp ?? null }));
}

/** Integer-valued raw reading of a varbind, as a decimal string, or null when it is not numeric. */
export function rawNumber(varbind: { type?: number; value?: unknown }): { raw: string; counter32: boolean } | null {
  const { type, value } = varbind;
  const counter32 = type === snmp.ObjectType.Counter32;
  if (typeof value === 'number' && Number.isFinite(value)) return { raw: String(value), counter32 };
  if (typeof value === 'bigint') return { raw: value.toString(), counter32 };
  if (Buffer.isBuffer(value)) {
    if (type === snmp.ObjectType.Counter64) return { raw: value.length ? BigInt(`0x${value.toString('hex')}`).toString() : '0', counter32: false };
    const text = value.toString('utf8').trim();
    return /^-?\d+(\.\d+)?$/.test(text) ? { raw: text, counter32 } : null;
  }
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return { raw: value.trim(), counter32 };
  return null;
}

/**
 * Turns one varbind into a sample. GAUGE: raw × scale. COUNTER: (raw − previous raw) / seconds × scale; a Counter32
 * that went down by wrapping is corrected by 2^32, any other decrease is a reset (no value, outcome COUNTER_RESET).
 * The first counter reading only primes the next rate (outcome OK, value null).
 */
export function readingFromVarbind(varbind: { type?: number; value?: unknown } | undefined, item: Pick<DueItem, 'valueType' | 'scale'>, previous: PreviousInstance | undefined, now: Date): { outcome: MetricOutcome; value: number | null; raw: string | null } {
  if (!varbind) return { outcome: 'ERROR', value: null, raw: null };
  if (snmp.isVarbindError(varbind as any)) return { outcome: 'NO_SUCH_OBJECT', value: null, raw: null };
  const parsed = rawNumber(varbind);
  if (!parsed) return { outcome: 'INVALID_VALUE', value: null, raw: null };
  if (item.valueType === 'GAUGE') {
    const value = Number(parsed.raw) * item.scale;
    return Number.isFinite(value) ? { outcome: 'OK', value, raw: parsed.raw } : { outcome: 'INVALID_VALUE', value: null, raw: null };
  }
  if (!/^\d+$/.test(parsed.raw)) return { outcome: 'INVALID_VALUE', value: null, raw: null };
  if (!previous?.lastRaw || !/^\d+$/.test(previous.lastRaw)) return { outcome: 'OK', value: null, raw: parsed.raw };
  const seconds = (now.getTime() - previous.lastObservedAt.getTime()) / 1000;
  if (seconds <= 0) return { outcome: 'OK', value: null, raw: parsed.raw };
  let delta = BigInt(parsed.raw) - BigInt(previous.lastRaw);
  if (delta < 0n && parsed.counter32 && BigInt(previous.lastRaw) < TWO_32) delta += TWO_32;
  if (delta < 0n) return { outcome: 'COUNTER_RESET', value: null, raw: parsed.raw };
  return { outcome: 'OK', value: (Number(delta) / seconds) * item.scale, raw: parsed.raw };
}

/** Reads all targets in batches of METRIC_GET_BATCH. A failed request marks its batch TIMEOUT or ERROR. */
export async function readTargets(session: Session, oids: string[], getFn: GetFn = get) {
  const result = new Map<string, { varbind?: any; failure?: MetricOutcome }>();
  for (let i = 0; i < oids.length; i += METRIC_GET_BATCH) {
    const batch = oids.slice(i, i + METRIC_GET_BATCH);
    try {
      const varbinds = await getFn(session, batch);
      batch.forEach((oid, index) => result.set(oid, { varbind: varbinds[index] }));
    } catch (error) {
      const failure: MetricOutcome = publicErrorCode(error) === 'SNMP_TIMEOUT' ? 'TIMEOUT' : 'ERROR';
      for (const oid of batch) result.set(oid, { failure });
      // A timed-out device will time out the next batches too: stop instead of waiting for each.
      if (failure === 'TIMEOUT') { for (const rest of oids.slice(i + METRIC_GET_BATCH)) result.set(rest, { failure }); break; }
    }
  }
  return result;
}

/** Polls the device's due items and stores samples + latest instance state. Returns counts, or null when nothing was due. */
export async function collectTemplateMetrics(prisma: PrismaClient, deviceId: string, session: Session, interfaces: PolledInterface[], now = new Date(), getFn: GetFn = get) {
  try {
    const items = (await prisma.metricItem.findMany({
      where: { deviceId, enabled: true, archivedAt: null },
      select: { id: true, oid: true, perInterface: true, valueType: true, scale: true, intervalMinutes: true, lastPolledAt: true },
    })).filter((item) => isDue(item as DueItem, now)) as DueItem[];
    if (!items.length) return null;
    const previous = new Map((await prisma.metricItemInstance.findMany({ where: { itemId: { in: items.map((item) => item.id) } }, select: { itemId: true, instance: true, lastRaw: true, lastObservedAt: true, lastOkAt: true } }))
      .map((row) => [`${row.itemId}|${row.instance}`, row]));
    const plan = items.flatMap((item) => itemTargets(item, interfaces).map((target) => ({ item, ...target })));
    // Two items on the same OID (e.g. two templates) share one read.
    const values = await readTargets(session, [...new Set(plan.map((target) => target.oid))], getFn);
    const readings: MetricReading[] = plan.map(({ item, oid, instance, label, adminUp }) => {
      const read = values.get(oid);
      const reading = read?.failure ? { outcome: read.failure, value: null, raw: null } : readingFromVarbind(read?.varbind, item, previous.get(`${item.id}|${instance}`), now);
      return { itemId: item.id, instance, label, adminUp, ...reading };
    });
    await storeReadings(prisma, items.map((item) => item.id), readings, now);
    const ok = readings.filter((reading) => reading.outcome === 'OK').length;
    return { items: items.length, samples: readings.length, ok, failed: readings.length - ok };
  } catch (error) {
    log('warn', 'template metric poll failed', { deviceId, errorCode: publicErrorCode(error) });
    return null;
  }
}

export async function storeReadings(prisma: PrismaClient, itemIds: string[], readings: MetricReading[], now: Date) {
  // A primed counter (OK without a value) is not a sample worth keeping; it only updates the instance's raw value.
  const samples = readings.filter((reading) => !(reading.outcome === 'OK' && reading.value === null));
  const writes: Prisma.PrismaPromise<unknown>[] = [];
  if (samples.length) writes.push(prisma.metricSample.createMany({ data: samples.map((reading) => ({ itemId: reading.itemId, instance: reading.instance, observedAt: now, value: reading.value, outcome: reading.outcome })) }));
  if (readings.length) {
    const r = readings;
    // Keeps the previous raw value when this read failed, so the next good counter read still gets a rate.
    writes.push(prisma.$executeRaw`
      INSERT INTO "MetricItemInstance" ("id", "itemId", "instance", "label", "adminUp", "lastObservedAt", "lastOutcome", "lastValue", "lastRaw", "lastOkAt")
      SELECT gen_random_uuid(), x.item_id, x.instance, x.label, x.admin_up, ${now}, x.outcome::"MetricSampleOutcome", x.value, x.raw, CASE WHEN x.outcome = 'OK' AND x.value IS NOT NULL THEN ${now}::timestamp ELSE NULL END
      FROM unnest(${r.map((x) => x.itemId)}::uuid[], ${r.map((x) => x.instance)}::text[], ${r.map((x) => x.label)}::text[], ${r.map((x) => x.adminUp)}::boolean[], ${r.map((x) => x.outcome)}::text[], ${r.map((x) => x.value)}::float8[], ${r.map((x) => x.raw)}::text[])
        AS x(item_id, instance, label, admin_up, outcome, value, raw)
      ON CONFLICT ("itemId", "instance") DO UPDATE SET
        "label" = COALESCE(EXCLUDED."label", "MetricItemInstance"."label"),
        "adminUp" = EXCLUDED."adminUp",
        "lastObservedAt" = EXCLUDED."lastObservedAt",
        "lastOutcome" = EXCLUDED."lastOutcome",
        "lastValue" = CASE WHEN EXCLUDED."lastOutcome" = 'OK' AND EXCLUDED."lastValue" IS NULL THEN "MetricItemInstance"."lastValue" ELSE EXCLUDED."lastValue" END,
        "lastRaw" = COALESCE(EXCLUDED."lastRaw", "MetricItemInstance"."lastRaw"),
        "lastOkAt" = COALESCE(EXCLUDED."lastOkAt", "MetricItemInstance"."lastOkAt")`);
  }
  writes.push(prisma.metricItem.updateMany({ where: { id: { in: itemIds } }, data: { lastPolledAt: now } }));
  await prisma.$transaction(writes);
}

const hourStart = (date: Date) => new Date(Math.floor(date.getTime() / 3_600_000) * 3_600_000);
const dayStart = (date: Date) => new Date(Math.floor(date.getTime() / 86_400_000) * 86_400_000);

/**
 * Re-aggregates the last ROLLUP_LOOKBACK_HOURS of complete hours into HOUR trends, and the days those hours touch into
 * DAY trends (from the hourly rows, weighted by count). Idempotent: rows are upserted on (item, instance, period, bucket).
 * Only OK samples with a value count; gaps stay gaps. Buckets are UTC.
 */
export async function rollupMetricTrends(prisma: PrismaClient, now = new Date()) {
  const to = hourStart(now);
  const from = new Date(to.getTime() - ROLLUP_LOOKBACK_HOURS * 3_600_000);
  const hourly = await prisma.$executeRaw`
    INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
    SELECT gen_random_uuid(), "itemId", "instance", 'HOUR'::"MetricTrendPeriod", date_trunc('hour', "observedAt"), min("value"), avg("value"), max("value"), count(*)::int
    FROM "MetricSample"
    WHERE "observedAt" >= ${from} AND "observedAt" < ${to} AND "outcome" = 'OK' AND "value" IS NOT NULL
    GROUP BY "itemId", "instance", date_trunc('hour', "observedAt")
    ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`;
  const dayFrom = dayStart(from);
  const daily = await prisma.$executeRaw`
    INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
    SELECT gen_random_uuid(), "itemId", "instance", 'DAY'::"MetricTrendPeriod", date_trunc('day', "bucketStart"), min("min"), sum("avg" * "count") / sum("count"), max("max"), sum("count")::int
    FROM "MetricTrend"
    WHERE "period" = 'HOUR' AND "bucketStart" >= ${dayFrom} AND "bucketStart" < ${to}
    GROUP BY "itemId", "instance", date_trunc('day', "bucketStart")
    ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`;
  return { hourly, daily };
}

/**
 * Removes raw samples older than their item's retentionDays (trends stay), hourly trends older than 90 days and daily
 * trends older than 730 days. Raw rows are only removed once they are older than the rollup lookback, so every removed
 * hour has already been aggregated.
 */
export async function pruneMetricHistory(prisma: PrismaClient, now = new Date()) {
  const rolledUpBefore = new Date(hourStart(now).getTime() - 3_600_000);
  const raw = await prisma.$executeRaw`
    DELETE FROM "MetricSample" s USING "MetricItem" i
    WHERE s."itemId" = i."id" AND s."observedAt" < ${now}::timestamp - make_interval(days => i."retentionDays") AND s."observedAt" < ${rolledUpBefore}`;
  const [hourly, daily] = await prisma.$transaction([
    prisma.metricTrend.deleteMany({ where: { period: 'HOUR', bucketStart: { lt: new Date(now.getTime() - HOURLY_TREND_RETENTION_DAYS * 86_400_000) } } }),
    prisma.metricTrend.deleteMany({ where: { period: 'DAY', bucketStart: { lt: new Date(now.getTime() - DAILY_TREND_RETENTION_DAYS * 86_400_000) } } }),
  ]);
  return { raw, hourly: hourly.count, daily: daily.count };
}
