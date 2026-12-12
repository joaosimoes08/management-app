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
export type PolledInterface = { ifIndex: number; name?: string; description?: string; adminUp?: boolean; speedMbps?: number };
export type DueItem = { id: string; oid: string; perInterface: boolean; valueType: 'GAUGE' | 'COUNTER'; scale: number; unit: string; intervalMinutes: number; lastPolledAt: Date | null };
/** What the Counter32 wrap check needs to know about the item and, for interface items, the interface. */
export type CounterContext = Pick<DueItem, 'valueType' | 'scale'> & Partial<Pick<DueItem, 'oid' | 'unit' | 'intervalMinutes'>> & { speedMbps?: number | null };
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
/** Octets per second assumed for an octet counter whose interface speed is unknown (1 Gbit/s). */
export const OCTET_COUNTER_CAP_BYTES_PER_SECOND = 1.25e8;
/** From this maxDelta on, a Counter32 wrap cannot be told apart from a reboot: such drops are resets. */
export const COUNTER32_AMBIGUOUS_DELTA = 2n ** 31n;
/** Headroom over the interface's line rate when bounding a plausible wrap. */
export const WRAP_SPEED_MARGIN = 1.1;
/** IF-MIB octet columns (ifInOctets, ifOutOctets, ifHCInOctets, ifHCOutOctets). */
const OCTET_COLUMNS = ['1.3.6.1.2.1.2.2.1.10', '1.3.6.1.2.1.2.2.1.16', '1.3.6.1.2.1.31.1.1.1.6', '1.3.6.1.2.1.31.1.1.1.10'];

export function isOctetCounter(item: Pick<CounterContext, 'oid' | 'unit'>) {
  const oid = (item.oid ?? '').replace(/^\./, '');
  return OCTET_COLUMNS.some((column) => oid === column || oid.startsWith(`${column}.`)) || item.unit === 'B/s';
}

/**
 * Largest increase a Counter32 can plausibly make between two reads, or null when a decrease can never be a wrap.
 * Octet counters: interface speed (bytes/s) × elapsed seconds × WRAP_SPEED_MARGIN, or OCTET_COUNTER_CAP_BYTES_PER_SECOND
 * × elapsed seconds when the speed is unknown. Elapsed is the time since the previous good read, never less than the
 * item's interval. Every other counter (errors, packets, discards...) has no bound: any decrease is a reset.
 */
export function counter32MaxDelta(item: CounterContext, seconds: number): number | null {
  if (!isOctetCounter(item)) return null;
  const elapsed = Math.max(seconds, (item.intervalMinutes ?? 0) * 60);
  const speed = item.speedMbps && item.speedMbps > 0 ? (item.speedMbps * 1_000_000) / 8 : null;
  return speed ? speed * elapsed * WRAP_SPEED_MARGIN : OCTET_COUNTER_CAP_BYTES_PER_SECOND * elapsed;
}

/**
 * A Counter32 decrease is a wrap only when the previous value was within maxDelta of 2^32, the new one is at most
 * maxDelta, and the wrapped increase itself is at most maxDelta. Anything else (a reboot, a counter clear) is a reset.
 *
 * When maxDelta reaches 2^31 (an octet counter with an unknown speed, whose 1.25e8 B/s cap reaches it after ~17 s, or a fast port) a wrap and
 * a reboot can no longer be told apart, so the drop is a reset: a real wrap then loses one sample (an honest gap),
 * whereas a reboot read as a wrap would draw a false spike and could fire an alert. Counter32 octet data is unreliable
 * on fast links; prefer the 64-bit HC counters (ifHCInOctets/ifHCOutOctets), which the built-in templates use.
 */
export function isCounter32Wrap(before: bigint, current: bigint, maxDelta: number | null) {
  if (maxDelta === null || before >= TWO_32 || current >= TWO_32 || current >= before) return false;
  const max = BigInt(Math.floor(Math.min(maxDelta, Number(TWO_32))));
  if (max >= COUNTER32_AMBIGUOUS_DELTA) return false;
  return before >= TWO_32 - max && current <= max && TWO_32 - before + current <= max;
}

export function isDue(item: Pick<DueItem, 'intervalMinutes' | 'lastPolledAt'>, now: Date) {
  return !item.lastPolledAt || now.getTime() - item.lastPolledAt.getTime() >= item.intervalMinutes * 60_000 - METRIC_DUE_SLACK_MS;
}

/** The OIDs one item reads: itself for scalars, column.ifIndex for each discovered interface (bounded). */
export function itemTargets(item: Pick<DueItem, 'oid' | 'perInterface'>, interfaces: PolledInterface[]) {
  if (!item.perInterface) return [{ oid: item.oid, instance: '', label: null as string | null, adminUp: null as boolean | null, speedMbps: null as number | null }];
  return interfaces.slice(0, METRIC_INSTANCES_PER_ITEM).map((row) => ({ oid: `${item.oid}.${row.ifIndex}`, instance: String(row.ifIndex), label: row.name || row.description || null, adminUp: row.adminUp ?? null, speedMbps: row.speedMbps ?? null }));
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
 * (corrected by 2^32) only when plausible (isCounter32Wrap); any other decrease is a reset: no value, outcome
 * COUNTER_RESET, and the new raw primes the next rate. The first counter reading only primes (outcome OK, value null).
 */
export function readingFromVarbind(varbind: { type?: number; value?: unknown } | undefined, item: CounterContext, previous: PreviousInstance | undefined, now: Date): { outcome: MetricOutcome; value: number | null; raw: string | null } {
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
  if (delta < 0n && parsed.counter32 && isCounter32Wrap(before, current, counter32MaxDelta(item, seconds))) delta += TWO_32;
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
      select: { id: true, oid: true, perInterface: true, valueType: true, scale: true, unit: true, intervalMinutes: true, lastPolledAt: true },
    })).filter((item) => isDue(item as DueItem, now)) as DueItem[];
    if (!items.length) return null;
    const previous = new Map((await prisma.metricItemInstance.findMany({ where: { itemId: { in: items.map((item) => item.id) } }, select: { itemId: true, instance: true, lastRaw: true, lastObservedAt: true, lastOkAt: true } }))
      .map((row) => [`${row.itemId}|${row.instance}`, row]));
    const plan = items.flatMap((item) => itemTargets(item, interfaces).map((target) => ({ item, ...target })));
    // Two items on the same OID (e.g. two templates) share one read.
    const values = await readTargets(session, [...new Set(plan.map((target) => target.oid))], getFn);
    const readings: MetricReading[] = plan.map(({ item, oid, instance, label, adminUp, speedMbps }) => {
      const read = values.get(oid);
      const reading = read?.failure ? { outcome: read.failure, value: null, raw: null } : readingFromVarbind(read?.varbind, { ...item, speedMbps }, previous.get(`${item.id}|${instance}`), now);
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

/** Longest span of raw samples aggregated in one transaction. */
export const ROLLUP_CHUNK_HOURS = 24;
/** Transaction-scoped advisory lock that serialises rollup chunks across worker replicas and overlapping passes. */
export const ROLLUP_LOCK_KEY = 830129041;
/** One chunk's transaction may take this long on a large catch-up (the default interactive timeout is 5 s). */
const ROLLUP_CHUNK_TIMEOUT_MS = 120_000;

/**
 * Aggregates complete hours of raw samples into HOUR trends, and the days those hours touch into DAY trends (from the
 * hourly rows, weighted by count). Per item it starts at the older of its watermark (rolledUpUntil) and the last
 * ROLLUP_LOOKBACK_HOURS, so hours a missed pass skipped are caught up and late samples are re-aggregated; an item never
 * rolled up starts at its oldest raw sample. Every chunk clamps that start to the first whole hour inside the item's
 * retention (now − retentionDays, rounded up to the hour): raw rows past retention are never aggregated, and an hour
 * whose older samples were already pruned is never overwritten with a partial aggregate.
 *
 * The span is processed in chunks of at most ROLLUP_CHUNK_HOURS, one transaction each, and every chunk moves the
 * watermark to its end, so an interrupted pass resumes where it stopped. Each chunk first takes
 * pg_try_advisory_xact_lock(ROLLUP_LOCK_KEY): while another runner (another worker replica, or an overlapping hourly
 * pass) holds it, this pass stops (locked: true) and leaves the work to that runner, so no two runs process the same
 * item at once. Idempotent (upserts on item, instance, period, bucket). Only OK samples with a value count; gaps stay
 * gaps. Buckets are UTC.
 */
export async function rollupMetricTrends(prisma: PrismaClient, now = new Date()) {
  const to = hourStart(now);
  const lookback = new Date(to.getTime() - ROLLUP_LOOKBACK_HOURS * 3_600_000);
  const totals = { hourly: 0, daily: 0, chunks: 0, locked: false };
  // The item's start, recomputed per chunk because each chunk moves the watermark. NULL (skipped) for an item with
  // neither a watermark nor samples.
  const bounds = Prisma.sql`
    SELECT x."id", GREATEST(date_trunc('hour', x.start_at), date_trunc('hour', x.cutoff) + CASE WHEN x.cutoff = date_trunc('hour', x.cutoff) THEN interval '0' ELSE interval '1 hour' END) AS from_at
    FROM (
      SELECT i."id", ${now}::timestamp - make_interval(days => i."retentionDays") AS cutoff,
        CASE WHEN i."rolledUpUntil" IS NULL
          THEN (SELECT min(m."observedAt") FROM "MetricSample" m WHERE m."itemId" = i."id")
          ELSE LEAST(i."rolledUpUntil", ${lookback}::timestamp) END AS start_at
      FROM "MetricItem" i
    ) x WHERE x.start_at IS NOT NULL`;
  const [first] = await prisma.$queryRaw<{ from_at: Date | null }[]>`SELECT min(b.from_at) AS from_at FROM (${bounds}) b`;
  if (!first?.from_at || first.from_at >= to) return totals;
  for (let chunkStart = first.from_at; chunkStart < to; chunkStart = new Date(chunkStart.getTime() + ROLLUP_CHUNK_HOURS * 3_600_000)) {
    const chunkEnd = new Date(Math.min(chunkStart.getTime() + ROLLUP_CHUNK_HOURS * 3_600_000, to.getTime()));
    // DAY rows for the days this chunk touches, from all of those days' HOUR rows that are complete (< to).
    const dayFrom = dayStart(chunkStart);
    const dayTo = new Date(Math.min(dayStart(new Date(chunkEnd.getTime() - 1)).getTime() + 86_400_000, to.getTime()));
    const done = await prisma.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(${ROLLUP_LOCK_KEY}::bigint) AS locked`;
      if (!lock?.locked) return null;
      const hourly = await tx.$executeRaw`
        WITH bounds AS (${bounds})
        INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
        SELECT gen_random_uuid(), s."itemId", s."instance", 'HOUR'::"MetricTrendPeriod", date_trunc('hour', s."observedAt"), min(s."value"), avg(s."value"), max(s."value"), count(*)::int
        FROM "MetricSample" s JOIN bounds b ON b."id" = s."itemId"
        WHERE s."observedAt" >= b.from_at AND s."observedAt" >= ${chunkStart} AND s."observedAt" < ${chunkEnd} AND s."outcome" = 'OK' AND s."value" IS NOT NULL
        GROUP BY s."itemId", s."instance", date_trunc('hour', s."observedAt")
        ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`;
      const daily = await tx.$executeRaw`
        WITH bounds AS (${bounds})
        INSERT INTO "MetricTrend" ("id", "itemId", "instance", "period", "bucketStart", "min", "avg", "max", "count")
        SELECT gen_random_uuid(), t."itemId", t."instance", 'DAY'::"MetricTrendPeriod", date_trunc('day', t."bucketStart"), min(t."min"), sum(t."avg" * t."count") / sum(t."count"), max(t."max"), sum(t."count")::int
        FROM "MetricTrend" t JOIN bounds b ON b."id" = t."itemId"
        WHERE t."period" = 'HOUR' AND t."bucketStart" >= date_trunc('day', b.from_at) AND t."bucketStart" >= ${dayFrom} AND t."bucketStart" < ${dayTo}
          AND date_trunc('day', b.from_at) < ${chunkEnd}
        GROUP BY t."itemId", t."instance", date_trunc('day', t."bucketStart")
        ON CONFLICT ("itemId", "instance", "period", "bucketStart") DO UPDATE SET "min" = EXCLUDED."min", "avg" = EXCLUDED."avg", "max" = EXCLUDED."max", "count" = EXCLUDED."count"`;
      await tx.$executeRaw`UPDATE "MetricItem" SET "rolledUpUntil" = ${chunkEnd} WHERE "rolledUpUntil" IS NULL OR "rolledUpUntil" < ${chunkEnd}`;
      return { hourly, daily };
    }, { timeout: ROLLUP_CHUNK_TIMEOUT_MS });
    if (!done) { totals.locked = true; break; }
    totals.hourly += done.hourly;
    totals.daily += done.daily;
    totals.chunks += 1;
  }
  return totals;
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
