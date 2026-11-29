-- Additive, keeps every existing row: tells a manual resolve apart from an auto-resolve, and records when the
-- condition behind a manually resolved alert cleared (so the next occurrence may reopen it).
CREATE TYPE "OperationalAlertResolutionKind" AS ENUM ('MANUAL', 'AUTO');

ALTER TABLE "OperationalAlert" ADD COLUMN "resolutionKind" "OperationalAlertResolutionKind",
ADD COLUMN "clearedAt" TIMESTAMP(3);

-- Backfill resolved rows: a resolver user means a person resolved it; otherwise the reconciler did.
UPDATE "OperationalAlert"
SET "resolutionKind" = CASE WHEN "resolvedById" IS NOT NULL THEN 'MANUAL'::"OperationalAlertResolutionKind" ELSE 'AUTO'::"OperationalAlertResolutionKind" END
WHERE "status" = 'RESOLVED';
