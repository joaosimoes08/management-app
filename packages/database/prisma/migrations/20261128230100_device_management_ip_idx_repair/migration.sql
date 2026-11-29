-- Guard for 20261128230000_device_management_ip_idx. If its CREATE INDEX CONCURRENTLY was interrupted, Postgres
-- leaves an INVALID "Device_managementIp_idx" behind, and the retried `IF NOT EXISTS` then skips it. That
-- migration has to stay a single statement (CONCURRENTLY cannot run in a transaction), so the check lives here.
-- Normal path: the index exists and is valid, so this does nothing.
-- Repair path (`prisma migrate resolve --rolled-back 20261128230000_device_management_ip_idx`, then
-- `migrate deploy`): drop the invalid index and build it again. This takes a short write lock on "Device"
-- (100,000 rows: about 0.1 s in a test), and only in that case.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'Device_managementIp_idx' AND n.nspname = current_schema() AND NOT i.indisvalid
  ) THEN
    DROP INDEX "Device_managementIp_idx";
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "Device_managementIp_idx" ON "Device"("managementIp");
