-- Additive: the SNMP trap receiver looks up Device by managementIp alone (no siteId) for every received trap,
-- and the operations trap-alert collector does the same with IN (...). The unique (siteId, managementIp) index
-- leads with siteId, so it cannot serve that predicate.
-- CONCURRENTLY so writers keep going while the index builds. It cannot run inside a transaction,
-- so this file holds exactly one statement (Prisma then sends it on its own, outside a transaction block).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Device_managementIp_idx" ON "Device"("managementIp");
