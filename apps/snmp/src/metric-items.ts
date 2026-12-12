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
/** lastOkAt is when lastRaw was read: both only move on a read that returned a number (never on timeouts or errors). */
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
/**
 * A Counter32 decrease is taken as a wrap only when the wrapped delta is under half the counter range, i.e. the previous
 * value was close to 2^32 and the new one close to 0. Anything else (a reboot, a counter clear) is a reset.
 */
export const COUNTER32_MAX_WRAP_DELTA = 2n ** 31n;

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
 * Turns one varbind into a sample. GAUGE: raw × scale. COUNTER: (raw − previous raw) / seconds since that previous raw
 * was read (lastOkAt, not lastObservedAt, which also moves on failed reads) × scale. A Counter32 decrease is a wrap
 * (corrected by 2^32) only when plausible (COUNTER32_MAX_WRAP_DELTA); any other decrease is a reset: no value, outcome
 * COUNTER_RESET, and the new raw primes the next rate. The first counter reading only primes (outcome OK, value null).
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
  if (!previous?.lastRaw || !/^\d+$/.test(previous.lastRaw) || !previous.lastOkAt) return { outcome: 'OK', value: null, raw: parsed.raw };
  const seconds = (now.getTime() - previous.lastOkAt.getTime()) / 1000;
  if (seconds <= 0) return { outcome: 'OK', value: null, raw: parsed.raw };
  const current = BigInt(parsed.raw);
  const before = BigInt(previous.lastRaw);
  let delta = current - before;
  if (delta < 0n && parsed.counter32 && before < TWO_32 && current < TWO_32 && TWO_32 - before + current < COUNTER32_MAX_WRAP_DELTA) delta += TWO_32;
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
    // Keeps the previous raw value (and lastOkAt, the time it was read) when this read failed, so the next good counter
    // read divides by the real time between the two raw values.
    writes.push(prisma.$executeRaw`
      INSERT INTO "MetricItemInstance" ("id", "itemId", "instance", "label", "adminUp", "lastObservedAt", "lastOutcome", "lastValue", "lastRaw", "lastOkAt")
      SELECT gen_random_uuid(), x.item_id, x.instance, x.label, x.admin_up, ${now}, x.outcome::"MetricSampleOutcome", x.value, x.raw, CASE WHEN x.raw IS NOT NULL THEN ${now}::timestamp ELSE NULL END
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
 * Aggregates complete hours of raw samples into HOUR trends, and the days those hours touch into DAY trends (from the
 * hourly rows, weighted by count). Per item it starts at the older of its watermark (rolledUpUntil) and the last
 * ROLLUP_LOOKBACK_HOURS, so hours a missed pass skipped are caught up and late samples are re-aggregated; items never
 * rolled up start at their first sample. Then the watermark moves to the current hour. Idempotent (upserts on
 * item, instance, period, bucket). Only OK samples with a value count; gaps stay gaps. Buckets are UTC.
 */
export async function rollupMetricTrends(prisma: PrismaClient, now = new Date()) {
  const to = hourStart(now);
  const lookback = new Date(to.getTime() - ROLLUP_LOOKBACK_HOURS * 3_600_000);
  const [hourly, daily] = await prisma.$transaction([
    prisma.$executeRaw`
      WITH bounds AS (SELECT "id", LEAST(COALESCE("rolledUpUntil", '-infinity'::timestamp), ${lookback}::timestamp) AS from_at FROM "MetricItem")
      INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
      SELECT gen_random_uuid(), s."itemId", s."instance", 'HOUR'::"MetricTrendPeriod", date_trunc('hour', s."observedAt"), min(s."value"), avg(s."value"), max(s."value"), count(*)::int
      FROM "MetricSample" s JOIN bounds b ON b."id" = s."itemId"
      WHERE s."observedAt" >= b.from_at AND s."observedAt" < ${to} AND s."outcome" = 'OK' AND s."value" IS NOT NULL
      GROUP BY s."itemId", s."instance", date_trunc('hour', s."observedAt")
      ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`,
    prisma.$executeRaw`
      WITH bounds AS (SELECT "id", date_trunc('day', LEAST(COALESCE("rolledUpUntil", '-infinity'::timestamp), ${lookback}::timestamp)) AS from_at FROM "MetricItem")
      INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
      SELECT gen_random_uuid(), t."itemId", t."instance", 'DAY'::"MetricTrendPeriod", date_trunc('day', t."bucketStart"), min(t."min"), sum(t."avg" * t."count") / sum(t."count"), max(t."max"), sum(t."count")::int
      FROM "MetricTrend" t JOIN bounds b ON b."id" = t."itemId"
      WHERE t."period" = 'HOUR' AND t."bucketStart" >= b.from_at AND t."bucketStart" < ${to}
      GROUP BY t."itemId", t."instance", date_trunc('day', t."bucketStart")
      ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`,
    prisma.$executeRaw`UPDATE "MetricItem" SET "rolledUpUntil" = ${to} WHERE "rolledUpUntil" IS NULL OR "rolledUpUntil" < ${to}`,
  ]);
  return { hourly, daily };
}

/**
 * Rolls up any hours not yet aggregated, then removes raw samples older than their item's retentionDays (trends stay),
 * hourly trends older than 90 days and daily trends older than 730 days. Raw rows are only removed below the item's
 * rollup watermark (rolledUpUntil), so no hour is deleted before it was aggregated; an item never rolled up keeps them.
 */
export async function pruneMetricHistory(prisma: PrismaClient, now = new Date()) {
  const trends = await rollupMetricTrends(prisma, now);
  const raw = await prisma.$executeRaw`
    DELETE FROM "MetricSample" s USING "MetricItem" i
    WHERE s."itemId" = i."id" AND i."rolledUpUntil" IS NOT NULL AND s."observedAt" < i."rolledUpUntil"
      AND s."observedAt" < ${now}::timestamp - make_interval(days => i."retentionDays")`;
  const [hourly, daily] = await prisma.$transaction([
    prisma.metricTrend.deleteMany({ where: { period: 'HOUR', bucketStart: { lt: new Date(now.getTime() - HOURLY_TREND_RETENTION_DAYS * 86_400_000) } } }),
    prisma.metricTrend.deleteMany({ where: { period: 'DAY', bucketStart: { lt: new Date(now.getTime() - DAILY_TREND_RETENTION_DAYS * 86_400_000) } } }),
  ]);
  return { raw, hourly: hourly.count, daily: daily.count, trends };
}
