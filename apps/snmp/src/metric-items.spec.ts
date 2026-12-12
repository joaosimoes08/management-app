import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as snmp from 'net-snmp';
import { counter32MaxDelta, isDue, isOctetCounter, itemTargets, METRIC_GET_BATCH, readingFromVarbind, readTargets } from './metric-items';

const now = new Date('2026-12-12T12:00:00Z');
const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const gauge = { valueType: 'GAUGE' as const, scale: 1 };
const counter = { valueType: 'COUNTER' as const, scale: 1 };
/** if.in_octets on a 10 Mbit/s interface, 5-min interval: a plausible wrap is at most 1.25e6 B/s × 300 s × 1.1 = 412.5 MB. */
const octets = { valueType: 'COUNTER' as const, scale: 1, oid: '1.3.6.1.2.1.2.2.1.10', unit: 'B/s', intervalMinutes: 5, speedMbps: 10 };
/** The built-in sw.if.in_errors: not an octet counter, so a Counter32 decrease is always a reset. */
const inErrors = { valueType: 'COUNTER' as const, scale: 1, oid: '1.3.6.1.2.1.2.2.1.14', unit: 'errors/s', intervalMinutes: 5, speedMbps: 10 };
const c32 = (value: number) => ({ type: snmp.ObjectType.Counter32, value });

test('due: never polled, or the interval (minus 30 s slack) has passed', () => {
  assert.equal(isDue({ intervalMinutes: 5, lastPolledAt: null }, now), true);
  assert.equal(isDue({ intervalMinutes: 5, lastPolledAt: secondsAgo(280) }, now), true, '5-min item on a 5-min poll is never skipped');
  assert.equal(isDue({ intervalMinutes: 15, lastPolledAt: secondsAgo(300) }, now), false);
});

test('targets: scalars read themselves, interface items read column.ifIndex with the interface name', () => {
  assert.deepEqual(itemTargets({ oid: '1.3.6.1.2.1.1.3.0', perInterface: false }, []), [{ oid: '1.3.6.1.2.1.1.3.0', instance: '', label: null, adminUp: null, speedMbps: null }]);
  assert.deepEqual(itemTargets({ oid: '1.3.6.1.2.1.2.2.1.8', perInterface: true }, [{ ifIndex: 3, name: 'Gi0/3', adminUp: false, speedMbps: 1000 }]), [{ oid: '1.3.6.1.2.1.2.2.1.8.3', instance: '3', label: 'Gi0/3', adminUp: false, speedMbps: 1000 }]);
  assert.equal(itemTargets({ oid: '1.3.6.1.2.1.2.2.1.8', perInterface: true }, Array.from({ length: 300 }, (_, i) => ({ ifIndex: i + 1 }))).length, 128);
});

test('gauge: value × scale; text and missing objects are not numbers', () => {
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.TimeTicks, value: 12345 }, { valueType: 'GAUGE', scale: 0.01 }, undefined, now), { outcome: 'OK', value: 123.45, raw: '12345' });
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.OctetString, value: Buffer.from('0.42') }, gauge, undefined, now), { outcome: 'OK', value: 0.42, raw: '0.42' });
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.OctetString, value: Buffer.from('Linux host') }, gauge, undefined, now).outcome, 'INVALID_VALUE');
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.NoSuchObject, value: null }, gauge, undefined, now).outcome, 'NO_SUCH_OBJECT');
  assert.equal(readingFromVarbind(undefined, gauge, undefined, now).outcome, 'ERROR');
});

test('counter: first read primes, then a per-second rate; Counter32 wrap is corrected; other decreases are resets', () => {
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 1000 }, counter, undefined, now), { outcome: 'OK', value: null, raw: '1000' });
  const previous = { lastRaw: '1000', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 31000 }, counter, previous, now), { outcome: 'OK', value: 100, raw: '31000' });
  const nearWrap = { ...previous, lastRaw: String(2 ** 32 - 1000) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 2000 }, octets, nearWrap, now), { outcome: 'OK', value: 10, raw: '2000' });
  const big = { ...previous, lastRaw: '90000000000' };
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('0100', 'hex') }, counter, big, now).outcome, 'COUNTER_RESET');
  // Counter64 arrives as a big-endian buffer.
  const c64 = { ...previous, lastRaw: '4294967296' };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('0100007530', 'hex') }, { valueType: 'COUNTER', scale: 8 }, c64, now), { outcome: 'OK', value: 800, raw: '4294997296' });
});

test('Counter32: a reboot (1,000,000 → 100) is a reset that re-primes, not a 14 M/s wrap', () => {
  const previous = { lastRaw: '1000000', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind(c32(100), octets, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  const mid = { ...previous, lastRaw: String(2 ** 31) };
  assert.equal(readingFromVarbind(c32(0), octets, mid, now).outcome, 'COUNTER_RESET');
  // The re-primed raw gives a normal rate on the next read.
  const reprimed = { lastRaw: '100', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 30100 }, counter, reprimed, now), { outcome: 'OK', value: 100, raw: '30100' });
});

test('Counter32: previous = 3e9 then a drop is a reset on a 10 Mbit/s port (Guita: 4.3 M/s and 5.98 M/s were reported as OK)', () => {
  const previous = { lastRaw: '3000000000', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  // 3e9 is below 2^32 − 412.5 MB, so neither drop can be a wrap.
  assert.deepEqual(readingFromVarbind(c32(100), octets, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  assert.deepEqual(readingFromVarbind(c32(500_000_000), octets, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '500000000' });
  // The same reads on the built-in sw.if.in_errors are resets whatever the speed.
  assert.deepEqual(readingFromVarbind(c32(100), inErrors, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  assert.deepEqual(readingFromVarbind(c32(500_000_000), inErrors, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '500000000' });
  // A new value above maxDelta is a reset even when the previous one was near 2^32.
  const high = { ...previous, lastRaw: String(2 ** 32 - 1000) };
  assert.equal(readingFromVarbind(c32(500_000_000), octets, high, now).outcome, 'COUNTER_RESET');
});

test('Counter32: maxDelta comes from the interface speed, else 1.25e8 B/s, for octet counters only', () => {
  assert.equal(isOctetCounter({ oid: '1.3.6.1.2.1.31.1.1.1.6', unit: 'B/s' }), true);
  assert.equal(isOctetCounter({ oid: '1.3.6.1.2.1.2.2.1.16.3', unit: '' }), true, 'scalar ifOutOctets instance');
  assert.equal(isOctetCounter({ oid: '1.3.6.1.4.1.9.9.1', unit: 'B/s' }), true, 'vendor byte counter by unit');
  assert.equal(isOctetCounter({ oid: '1.3.6.1.2.1.2.2.1.14', unit: 'errors/s' }), false);
  assert.equal(counter32MaxDelta(octets, 300), 1_250_000 * 300 * 1.1);
  assert.equal(counter32MaxDelta({ ...octets, speedMbps: null }, 300), 1.25e8 * 300);
  assert.equal(counter32MaxDelta(octets, 60), 1_250_000 * 300 * 1.1, 'never less than the item interval');
  assert.equal(counter32MaxDelta(octets, 600), 1_250_000 * 600 * 1.1, 'grows with the real gap after a timeout');
  assert.equal(counter32MaxDelta(inErrors, 300), null);
});

test('Counter32: a real wrap near 2^32 is corrected by 2^32', () => {
  const previous = { lastRaw: String(2 ** 32 - 10_000), lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind(c32(20_000), octets, previous, now), { outcome: 'OK', value: 100, raw: '20000' });
  // Largest plausible wrap on 10 Mbit/s: previous 2^32 − 200 MB, new 200 MB → 400 MB in 300 s.
  const far = { ...previous, lastRaw: String(2 ** 32 - 200_000_000) };
  assert.deepEqual(readingFromVarbind(c32(200_000_000), octets, far, now), { outcome: 'OK', value: 400_000_000 / 300, raw: '200000000' });
  // A Counter64 (or untyped) decrease is never a wrap.
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('4e20', 'hex') }, octets, previous, now).outcome, 'COUNTER_RESET');
});

test('Counter32: when maxDelta reaches 2^31 a wrap cannot be told from a reboot, so a drop is a reset', () => {
  const previous = { lastRaw: '3000000000', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  // Unknown speed: 1.25e8 B/s × 300 s = 37.5 GB ≥ 2^31.
  assert.deepEqual(readingFromVarbind(c32(100), { ...octets, speedMbps: null }, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  // Known 1 Gbit/s port: 1.25e8 B/s × 300 s × 1.1 ≥ 2^31.
  assert.deepEqual(readingFromVarbind(c32(100), { ...octets, speedMbps: 1000 }, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  // Even a drop that looks exactly like a wrap (2^32 − 1000 → 1000) is a reset there.
  const nearTop = { ...previous, lastRaw: String(2 ** 32 - 1000) };
  assert.equal(readingFromVarbind(c32(1000), { ...octets, speedMbps: 1000 }, nearTop, now).outcome, 'COUNTER_RESET');
  // Just under the limit a wrap is still corrected: 50 Mbit/s × 300 s × 1.1 = 2.06e9 < 2^31.
  assert.deepEqual(readingFromVarbind(c32(1000), { ...octets, speedMbps: 50 }, nearTop, now), { outcome: 'OK', value: 2000 / 300, raw: '1000' });
});

test('Counter32: an error counter that wraps near 2^32 is a reset (non-octet counters never wrap)', () => {
  const previous = { lastRaw: String(2 ** 32 - 10), lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind(c32(5), inErrors, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '5' });
  // The next read is a normal rate from the re-primed raw.
  const reprimed = { lastRaw: '5', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind(c32(305), inErrors, reprimed, now), { outcome: 'OK', value: 1, raw: '305' });
});

test('counter rate divides by the time of the last good read, not the last (failed) attempt', () => {
  // Good read 10 min ago (raw 0), a timeout 1 s ago (lastObservedAt moved, lastRaw/lastOkAt kept), good read now.
  const afterTimeout = { lastRaw: '0', lastObservedAt: secondsAgo(1), lastOkAt: secondsAgo(600) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 60_000 }, counter, afterTimeout, now), { outcome: 'OK', value: 100, raw: '60000' });
  // No good read yet: only primes.
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 60_000 }, counter, { lastRaw: '0', lastObservedAt: secondsAgo(1), lastOkAt: null }, now), { outcome: 'OK', value: null, raw: '60000' });
});

test('reads in batches; a timeout marks the rest TIMEOUT without waiting for each batch', async () => {
  const oids = Array.from({ length: METRIC_GET_BATCH * 3 }, (_, i) => `1.3.6.1.2.1.2.2.1.8.${i + 1}`);
  let calls = 0;
  const ok = await readTargets({} as never, oids, async (_session, batch) => { calls += 1; return batch.map((oid) => ({ oid, type: snmp.ObjectType.Integer, value: 1 })); });
  assert.equal(calls, 3);
  assert.equal(ok.size, oids.length);
  calls = 0;
  const timeout = Object.assign(new Error('timed out'), { name: 'RequestTimedOutError' });
  const failed = await readTargets({} as never, oids, async () => { calls += 1; throw timeout; });
  assert.equal(calls, 1);
  assert.ok([...failed.values()].every((entry) => entry.failure === 'TIMEOUT'));
});
