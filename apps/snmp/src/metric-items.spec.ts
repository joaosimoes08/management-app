import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as snmp from 'net-snmp';
import { isDue, itemTargets, METRIC_GET_BATCH, readingFromVarbind, readTargets } from './metric-items';

const now = new Date('2026-12-12T12:00:00Z');
const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const gauge = { valueType: 'GAUGE' as const, scale: 1 };
const counter = { valueType: 'COUNTER' as const, scale: 1 };

test('due: never polled, or the interval (minus 30 s slack) has passed', () => {
  assert.equal(isDue({ intervalMinutes: 5, lastPolledAt: null }, now), true);
  assert.equal(isDue({ intervalMinutes: 5, lastPolledAt: secondsAgo(280) }, now), true, '5-min item on a 5-min poll is never skipped');
  assert.equal(isDue({ intervalMinutes: 15, lastPolledAt: secondsAgo(300) }, now), false);
});

test('targets: scalars read themselves, interface items read column.ifIndex with the interface name', () => {
  assert.deepEqual(itemTargets({ oid: '1.3.6.1.2.1.1.3.0', perInterface: false }, []), [{ oid: '1.3.6.1.2.1.1.3.0', instance: '', label: null, adminUp: null }]);
  assert.deepEqual(itemTargets({ oid: '1.3.6.1.2.1.2.2.1.8', perInterface: true }, [{ ifIndex: 3, name: 'Gi0/3', adminUp: false }]), [{ oid: '1.3.6.1.2.1.2.2.1.8.3', instance: '3', label: 'Gi0/3', adminUp: false }]);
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
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 2000 }, counter, nearWrap, now), { outcome: 'OK', value: 10, raw: '2000' });
  const big = { ...previous, lastRaw: '90000000000' };
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('0100', 'hex') }, counter, big, now).outcome, 'COUNTER_RESET');
  // Counter64 arrives as a big-endian buffer.
  const c64 = { ...previous, lastRaw: '4294967296' };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('0100007530', 'hex') }, { valueType: 'COUNTER', scale: 8 }, c64, now), { outcome: 'OK', value: 800, raw: '4294997296' });
});

test('Counter32: a reboot (1,000,000 → 100) is a reset that re-primes, not a 14 M/s wrap', () => {
  const previous = { lastRaw: '1000000', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 100 }, counter, previous, now), { outcome: 'COUNTER_RESET', value: null, raw: '100' });
  // Just below half the range is still a reboot when the previous value was low (wrapped delta ≥ 2^31).
  const mid = { ...previous, lastRaw: String(2 ** 31) };
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 0 }, counter, mid, now).outcome, 'COUNTER_RESET');
  // The re-primed raw gives a normal rate on the next read.
  const reprimed = { lastRaw: '100', lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 30100 }, counter, reprimed, now), { outcome: 'OK', value: 100, raw: '30100' });
});

test('Counter32: a real wrap near 2^32 is corrected by 2^32', () => {
  const previous = { lastRaw: String(2 ** 32 - 10_000), lastObservedAt: secondsAgo(300), lastOkAt: secondsAgo(300) };
  assert.deepEqual(readingFromVarbind({ type: snmp.ObjectType.Counter32, value: 20_000 }, counter, previous, now), { outcome: 'OK', value: 100, raw: '20000' });
  // A Counter64 (or untyped) decrease is never a wrap.
  assert.equal(readingFromVarbind({ type: snmp.ObjectType.Counter64, value: Buffer.from('4e20', 'hex') }, counter, previous, now).outcome, 'COUNTER_RESET');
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
