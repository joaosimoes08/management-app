-- Metrics, alert rules and templates (MVP). Additive only: new enums and tables, no change to existing tables.
-- CreateEnum
CREATE TYPE "MetricValueType" AS ENUM ('GAUGE', 'COUNTER');

-- CreateEnum
CREATE TYPE "MetricSampleOutcome" AS ENUM ('OK', 'TIMEOUT', 'NO_SUCH_OBJECT', 'INVALID_VALUE', 'COUNTER_RESET', 'ERROR');

-- CreateEnum
CREATE TYPE "MetricRuleFunction" AS ENUM ('LAST', 'AVG', 'MIN', 'MAX');

-- CreateEnum
CREATE TYPE "MetricRuleOperator" AS ENUM ('GT', 'GE', 'LT', 'LE', 'EQ', 'NE');

-- CreateEnum
CREATE TYPE "MetricRuleStateValue" AS ENUM ('OK', 'PROBLEM', 'NO_DATA');

-- CreateEnum
CREATE TYPE "MetricTrendPeriod" AS ENUM ('HOUR', 'DAY');

-- CreateTable
CREATE TABLE "MetricTemplate" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "builtInKey" TEXT,
    "currentVersion" INTEGER NOT NULL DEFAULT 1,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetricTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricTemplateVersion" (
    "id" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "changeNote" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MetricTemplateVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricTemplateLink" (
    "id" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "appliedVersion" INTEGER NOT NULL,
    "overrides" JSONB NOT NULL DEFAULT '{}',
    "lastPropagatedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetricTemplateLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricItem" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "linkId" UUID,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "oid" TEXT NOT NULL,
    "perInterface" BOOLEAN NOT NULL DEFAULT false,
    "valueType" "MetricValueType" NOT NULL DEFAULT 'GAUGE',
    "scale" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "unit" TEXT NOT NULL DEFAULT '',
    "intervalMinutes" INTEGER NOT NULL DEFAULT 5,
    "retentionDays" INTEGER NOT NULL DEFAULT 7,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "archivedAt" TIMESTAMP(3),
    "lastPolledAt" TIMESTAMP(3),
    "rolledUpUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetricItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricItemInstance" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "instance" TEXT NOT NULL DEFAULT '',
    "label" TEXT,
    "adminUp" BOOLEAN,
    "lastObservedAt" TIMESTAMP(3) NOT NULL,
    "lastOutcome" "MetricSampleOutcome" NOT NULL,
    "lastValue" DOUBLE PRECISION,
    "lastRaw" TEXT,
    "lastOkAt" TIMESTAMP(3),

    CONSTRAINT "MetricItemInstance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricSample" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "instance" TEXT NOT NULL DEFAULT '',
    "observedAt" TIMESTAMP(3) NOT NULL,
    "value" DOUBLE PRECISION,
    "outcome" "MetricSampleOutcome" NOT NULL,

    CONSTRAINT "MetricSample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricTrend" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "instance" TEXT NOT NULL DEFAULT '',
    "period" "MetricTrendPeriod" NOT NULL,
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "min" DOUBLE PRECISION NOT NULL,
    "avg" DOUBLE PRECISION NOT NULL,
    "max" DOUBLE PRECISION NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "MetricTrend_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricAlertRule" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "linkId" UUID,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "function" "MetricRuleFunction" NOT NULL DEFAULT 'LAST',
    "windowMinutes" INTEGER NOT NULL DEFAULT 0,
    "operator" "MetricRuleOperator",
    "threshold" DOUBLE PRECISION,
    "recoveryOperator" "MetricRuleOperator",
    "recoveryThreshold" DOUBLE PRECISION,
    "noDataMinutes" INTEGER,
    "severity" "OperationalAlertSeverity" NOT NULL DEFAULT 'WARNING',
    "ignoreAdminDown" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetricAlertRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetricRuleState" (
    "id" UUID NOT NULL,
    "ruleId" UUID NOT NULL,
    "instance" TEXT NOT NULL DEFAULT '',
    "state" "MetricRuleStateValue" NOT NULL,
    "since" TIMESTAMP(3) NOT NULL,
    "lastValue" DOUBLE PRECISION,
    "lastEvaluatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetricRuleState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MetricTemplate_name_key" ON "MetricTemplate"("name");

-- CreateIndex
CREATE UNIQUE INDEX "MetricTemplate_builtInKey_key" ON "MetricTemplate"("builtInKey");

-- CreateIndex
CREATE UNIQUE INDEX "MetricTemplateVersion_templateId_version_key" ON "MetricTemplateVersion"("templateId", "version");

-- CreateIndex
CREATE INDEX "MetricTemplateLink_deviceId_idx" ON "MetricTemplateLink"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "MetricTemplateLink_templateId_deviceId_key" ON "MetricTemplateLink"("templateId", "deviceId");

-- CreateIndex
CREATE INDEX "MetricItem_linkId_idx" ON "MetricItem"("linkId");

-- CreateIndex
CREATE UNIQUE INDEX "MetricItem_deviceId_key_key" ON "MetricItem"("deviceId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "MetricItemInstance_itemId_instance_key" ON "MetricItemInstance"("itemId", "instance");

-- CreateIndex
CREATE INDEX "MetricSample_itemId_instance_observedAt_idx" ON "MetricSample"("itemId", "instance", "observedAt");

-- CreateIndex
CREATE INDEX "MetricSample_observedAt_idx" ON "MetricSample"("observedAt");

-- CreateIndex
CREATE INDEX "MetricTrend_period_bucketStart_idx" ON "MetricTrend"("period", "bucketStart");

-- CreateIndex
CREATE UNIQUE INDEX "MetricTrend_itemId_instance_period_bucketStart_key" ON "MetricTrend"("itemId", "instance", "period", "bucketStart");

-- CreateIndex
CREATE INDEX "MetricAlertRule_itemId_idx" ON "MetricAlertRule"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "MetricAlertRule_deviceId_key_key" ON "MetricAlertRule"("deviceId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "MetricRuleState_ruleId_instance_key" ON "MetricRuleState"("ruleId", "instance");

-- AddForeignKey
ALTER TABLE "MetricTemplateVersion" ADD CONSTRAINT "MetricTemplateVersion_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "MetricTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricTemplateLink" ADD CONSTRAINT "MetricTemplateLink_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "MetricTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricTemplateLink" ADD CONSTRAINT "MetricTemplateLink_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricItem" ADD CONSTRAINT "MetricItem_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricItem" ADD CONSTRAINT "MetricItem_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "MetricTemplateLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricItemInstance" ADD CONSTRAINT "MetricItemInstance_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "MetricItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricSample" ADD CONSTRAINT "MetricSample_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "MetricItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricTrend" ADD CONSTRAINT "MetricTrend_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "MetricItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricAlertRule" ADD CONSTRAINT "MetricAlertRule_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricAlertRule" ADD CONSTRAINT "MetricAlertRule_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "MetricItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricAlertRule" ADD CONSTRAINT "MetricAlertRule_linkId_fkey" FOREIGN KEY ("linkId") REFERENCES "MetricTemplateLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetricRuleState" ADD CONSTRAINT "MetricRuleState_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "MetricAlertRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

