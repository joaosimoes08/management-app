import { createHash } from 'node:crypto';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';

/** The part of ioredis the gate uses, so tests can pass a stand-in. */
export type SessionAuditStore = { set(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<'OK' | null> };

/**
 * PB-1 (audit policy decided by Joao on 2026-11-28): write one AUTHENTICATED audit row per sign-in session,
 * not one per request. A session is the token's `sid` (Keycloak), else `session_state`, else `jti`, together
 * with the user and the client IP, so a session seen from a new address is recorded again.
 *
 * An in-process cache answers repeat requests without a round trip. Redis (`SET NX EX`) makes the decision
 * across API instances and restarts. If Redis is unavailable the row is written (fail open: the audit can only
 * get more complete), and the in-process cache still keeps it to one row per session per process.
 * Without any session id the row is written on every request, as before.
 */
@Injectable()
export class SessionAuditGate implements OnModuleInit, OnModuleDestroy {
  static readonly TTL_SECONDS = 12 * 60 * 60;
  static readonly MAX_LOCAL_ENTRIES = 10_000;
  private static readonly REDIS_TIMEOUT_MS = 500;
  private readonly seen = new Map<string, number>();
  private ownedRedis?: Redis;

  constructor(private store?: SessionAuditStore, private readonly now: () => number = Date.now) {}

  onModuleInit() {
    if (this.store) return;
    this.ownedRedis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false });
    this.ownedRedis.on('error', () => undefined);
    void this.ownedRedis.connect().catch(() => undefined);
    this.store = this.ownedRedis as unknown as SessionAuditStore;
  }

  async onModuleDestroy() {
    if (this.ownedRedis) { this.ownedRedis.disconnect(); this.ownedRedis = undefined; }
  }

  static sessionKey(input: { userId: string; sessionId?: string; ipAddress?: string }): string | undefined {
    if (!input.sessionId) return undefined;
    return createHash('sha256').update(`${input.userId}\u0000${input.sessionId}\u0000${input.ipAddress ?? ''}`).digest('hex');
  }

  /** True when this session has not had its AUTHENTICATED row yet (within the TTL), so the caller should write it. */
  async firstInSession(key: string | undefined): Promise<boolean> {
    if (!key) return true;
    const now = this.now();
    const expiresAt = this.seen.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;
    // Claim locally before awaiting, so parallel requests in this process don't both write.
    this.remember(key, now + SessionAuditGate.TTL_SECONDS * 1000);
    if (!this.store) return true;
    try {
      const result = await Promise.race([
        this.store.set(`audit:authenticated:${key}`, '1', 'EX', SessionAuditGate.TTL_SECONDS, 'NX'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), SessionAuditGate.REDIS_TIMEOUT_MS).unref()),
      ]);
      return result === 'OK';
    } catch {
      return true;
    }
  }

  private remember(key: string, expiresAt: number) {
    this.seen.delete(key);
    this.seen.set(key, expiresAt);
    if (this.seen.size <= SessionAuditGate.MAX_LOCAL_ENTRIES) return;
    const now = this.now();
    for (const [entry, until] of this.seen) if (until <= now) this.seen.delete(entry);
    // Still full: drop the oldest entries (Map keeps insertion order). Worst case is one extra row for them.
    for (const entry of this.seen.keys()) {
      if (this.seen.size <= SessionAuditGate.MAX_LOCAL_ENTRIES) break;
      this.seen.delete(entry);
    }
  }
}
