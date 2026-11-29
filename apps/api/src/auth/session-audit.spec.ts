import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { AuthService } from './auth.service';
import { sessionIdOf } from './auth.guard';
import { SessionAuditGate, SessionAuditStore } from './session-audit-gate';

/** PB-1: one AUTHENTICATED audit row per sign-in session, not one per request. */

function existingUserPrisma() {
  const stored = { id: 'user-1', externalId: 'kc-1', username: 'reader', displayName: 'Reader', email: 'r@example.test', roles: [{ role: 'READ_ONLY' }] };
  return {
    user: { findUnique: async () => stored, update: async () => stored, upsert: async () => stored },
    $transaction: async () => { throw new Error('roles are unchanged, no role write expected'); },
  };
}

/** A shared Redis stand-in: SET NX EX semantics with a clock. */
function fakeRedis(clock: () => number) {
  const keys = new Map<string, number>();
  const calls: string[] = [];
  const store: SessionAuditStore = {
    set: async (key, _value, _ex, seconds) => {
      calls.push(key);
      const until = keys.get(key);
      if (until !== undefined && until > clock()) return null;
      keys.set(key, clock() + seconds * 1000);
      return 'OK';
    },
  };
  return { store, calls };
}

function setup(store?: SessionAuditStore, clock = () => 1_000_000) {
  const rows: Array<{ action: string; userId?: string; ipAddress?: string }> = [];
  const audit = { record: async (input: any) => { rows.push(input); } };
  const service = new AuthService(existingUserPrisma() as never, audit as never, new SessionAuditGate(store, clock));
  return { service, rows };
}

const request = (extra: Record<string, unknown> = {}) => ({ externalId: 'kc-1', username: 'reader', displayName: 'Reader', email: 'r@example.test', roles: ['READ_ONLY'], ipAddress: '10.0.0.5', sessionId: 'sid-A', ...extra });

describe('AUTHENTICATED audit: one row per sign-in session (PB-1)', () => {
  it('repeated requests within one session write exactly one row', async () => {
    let now = 1_000_000;
    const redis = fakeRedis(() => now);
    const { service, rows } = setup(redis.store, () => now);
    for (let i = 0; i < 25; i++) { await service.syncUser(request()); now += 30_000; }
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { userId: 'user-1', action: 'AUTHENTICATED', entityType: 'User', entityId: 'user-1', ipAddress: '10.0.0.5' }, 'the row itself is unchanged');
    assert.equal(redis.calls.length, 1, 'repeat requests are answered in-process, without a Redis round trip');
  });

  it('parallel first requests of one session still write one row', async () => {
    const { service, rows } = setup(fakeRedis(() => 1).store, () => 1);
    await Promise.all(Array.from({ length: 10 }, () => service.syncUser(request())));
    assert.equal(rows.length, 1);
  });

  it('a new session, or the same session from a new IP address, writes a new row', async () => {
    const { service, rows } = setup(fakeRedis(() => 1).store, () => 1);
    await service.syncUser(request());
    await service.syncUser(request({ sessionId: 'sid-B' }));
    await service.syncUser(request({ ipAddress: '10.9.9.9' }));
    await service.syncUser(request());
    assert.deepEqual(rows.map((row) => row.ipAddress), ['10.0.0.5', '10.0.0.5', '10.9.9.9']);
  });

  it('another API instance that already recorded the session (shared Redis) means no second row', async () => {
    const redis = fakeRedis(() => 1);
    const first = setup(redis.store, () => 1);
    const second = setup(redis.store, () => 1);
    await first.service.syncUser(request());
    await second.service.syncUser(request());
    assert.equal(first.rows.length + second.rows.length, 1);
  });

  it('records again once the 12-hour window has passed', async () => {
    let now = 0;
    const { service, rows } = setup(fakeRedis(() => now).store, () => now);
    await service.syncUser(request());
    now += SessionAuditGate.TTL_SECONDS * 1000 - 1;
    await service.syncUser(request());
    now += 2;
    await service.syncUser(request());
    assert.equal(rows.length, 2);
  });

  it('fails open when Redis is down: the row is written, then kept to one per session in this process', async () => {
    const failing: SessionAuditStore = { set: async () => { throw new Error('ECONNREFUSED'); } };
    const { service, rows } = setup(failing);
    await service.syncUser(request());
    await service.syncUser(request());
    assert.equal(rows.length, 1);
  });

  it('a token without any session id is audited on every request, as before', async () => {
    const { service, rows } = setup(fakeRedis(() => 1).store, () => 1);
    await service.syncUser(request({ sessionId: undefined }));
    await service.syncUser(request({ sessionId: undefined }));
    assert.equal(rows.length, 2);
  });

  it('the in-process cache stays bounded', async () => {
    const gate = new SessionAuditGate(undefined, () => 1);
    for (let i = 0; i < SessionAuditGate.MAX_LOCAL_ENTRIES + 50; i++) await gate.firstInSession(`k${i}`);
    assert.equal((gate as any).seen.size, SessionAuditGate.MAX_LOCAL_ENTRIES);
  });

  it('takes the session id from sid, then session_state, then jti', () => {
    assert.equal(sessionIdOf({ sid: 's', session_state: 'st', jti: 'j' }), 's');
    assert.equal(sessionIdOf({ session_state: 'st', jti: 'j' }), 'st');
    assert.equal(sessionIdOf({ jti: 'j' }), 'j');
    assert.equal(sessionIdOf({ sid: '' }), undefined);
    assert.equal(sessionIdOf({}), undefined);
  });

  it('the session key does not contain the raw session id', () => {
    const key = SessionAuditGate.sessionKey({ userId: 'u', sessionId: 'secret-sid', ipAddress: '1.2.3.4' })!;
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(SessionAuditGate.sessionKey({ userId: 'u' }), undefined);
  });
});
