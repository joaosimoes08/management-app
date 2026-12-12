-- Additive: concurrency token for metric templates, bumped on every save (name/description-only saves included).
ALTER TABLE "MetricTemplate" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;
