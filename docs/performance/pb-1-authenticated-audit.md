# PB-1: one AUTHENTICATED audit row per sign-in session

Follow-up to the Step 20 G3 decision (`step-20-audit-writes.md`) and the open item in `after-2026-11.md` (item 5).

## Decision (Joao, 2026-11-28)
`AuthGuard` → `AuthService.syncUser` writes the `AUTHENTICATED` audit row once per sign-in session, not on every request. No other audit event changes.

## Why
On the dev stack on 2026-11-28, 79,258 of the 80,263 AuditLog rows written in the last 7 days (98.7 %) were `AUTHENTICATED`. AuditLog was 110 MB, the largest table. Each of those rows was one synchronous INSERT, writing 7 indexes, on the request path of every API call, polls included.

## How it works (`apps/api/src/auth/session-audit-gate.ts`)
- **Session:** the token's `sid`, else `session_state`, else `jti`. It is keyed together with the user id and the client IP, so the same session seen from a new address is recorded again. The key is a SHA-256 hash, so the raw session id is not stored in Redis.
- **Window:** 12 hours. A session that lasts longer is recorded again after 12 h.
- **Decision:** an in-process cache answers repeat requests with no round trip. Redis `SET NX EX` (`audit:authenticated:<hash>`) makes the decision across API instances and restarts.
- **Fail open:** if Redis is unavailable or slower than 500 ms, the row is written. The in-process cache still keeps it to one row per session per process.
- **No session id in the token:** the row is written on every request, as before.

## Existing data
No rows are deleted. Existing `AUTHENTICATED` rows age out through the normal audit retention (`auditRetentionDays`).

## Rollback
Revert this change. Every request is audited again from that point.
