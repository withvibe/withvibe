-- Stage 2 additive change. Requires reviewed 20261016-runtime-observations.sql.
-- Generated from schema files only; never applied to a live database here.
-- No Prisma migration baseline exists. Review and apply once in staging first.
BEGIN;
-- AlterTable
ALTER TABLE "ComputeRuntimeObservation" ADD COLUMN     "lastEventVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ComputeRuntimeObservation" ADD COLUMN "lastVerifiedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ComputeLaunchIntent" (
    "generation" INTEGER NOT NULL,
    "cancelRequestedAt" TIMESTAMP(3),
    "id" TEXT NOT NULL,
    "activeEnvId" TEXT,
    "envId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "destination" "FargateDestination" NOT NULL,
    "region" TEXT NOT NULL,
    "clusterArn" TEXT NOT NULL,
    "roleArn" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "taskDefinitionArn" TEXT NOT NULL,
    "runInput" JSONB NOT NULL,
    "requestHash" TEXT NOT NULL,
    "bridgeCert" TEXT NOT NULL,
    "taskArn" TEXT,
    "state" TEXT NOT NULL DEFAULT 'prepared',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "firstSubmittedAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComputeLaunchIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComputeEnvLifecycle" (
    "envId" TEXT PRIMARY KEY,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "desired" TEXT NOT NULL DEFAULT 'stopped'
);

-- CreateTable
CREATE TABLE "ComputeLifecycleEvent" (
    "id" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "taskArn" TEXT NOT NULL,
    "providerVersion" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "ComputeLifecycleEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CloudComputeBudget" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "currency" TEXT NOT NULL,
    "limitMicroMinor" BIGINT NOT NULL,
    "safetyBufferMicroMinor" BIGINT NOT NULL,
    "reservationDurationMs" INTEGER NOT NULL,
    "maxUsageAgeMs" INTEGER NOT NULL,
    "usageVerifiedAt" TIMESTAMP(3),
    "catalog" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CloudComputeBudget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CloudComputeReservation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "envId" TEXT NOT NULL,
    "budgetId" TEXT NOT NULL,
    "launchIntentId" TEXT,
    "sizeId" TEXT NOT NULL,
    "rateVersion" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "cpu" INTEGER NOT NULL,
    "memoryMiB" INTEGER NOT NULL,
    "microMinorPerMinute" TEXT NOT NULL,
    "reservedMicroMinor" BIGINT NOT NULL,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CloudComputeReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CloudBudgetSignal" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "budgetId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CloudBudgetSignal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ComputeLaunchIntent_activeEnvId_key" ON "ComputeLaunchIntent"("activeEnvId");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeLaunchIntent_taskDefinitionArn_key" ON "ComputeLaunchIntent"("taskDefinitionArn");

-- CreateIndex
CREATE UNIQUE INDEX "ComputeLaunchIntent_taskArn_key" ON "ComputeLaunchIntent"("taskArn");

-- CreateIndex
CREATE INDEX "ComputeLaunchIntent_deploymentId_state_leaseUntil_idx" ON "ComputeLaunchIntent"("deploymentId", "state", "leaseUntil");

-- CreateIndex
CREATE INDEX "ComputeLifecycleEvent_state_nextAttemptAt_idx" ON "ComputeLifecycleEvent"("state", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "CloudComputeBudget_workspaceId_periodStart_key" ON "CloudComputeBudget"("workspaceId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "CloudComputeReservation_launchIntentId_key" ON "CloudComputeReservation"("launchIntentId");

-- CreateIndex
CREATE INDEX "CloudComputeReservation_workspaceId_settledAt_idx" ON "CloudComputeReservation"("workspaceId", "settledAt");

-- Defense in depth; these constraints are not expressible by Prisma schema.
ALTER TABLE "CloudComputeBudget" ADD CONSTRAINT "CloudComputeBudget_policy_check" CHECK (
  "periodEnd" > "periodStart" AND "limitMicroMinor" > 0 AND
  "safetyBufferMicroMinor" >= 0 AND "safetyBufferMicroMinor" < "limitMicroMinor" AND
  "reservationDurationMs" > 0 AND "maxUsageAgeMs" > 0
);
ALTER TABLE "CloudComputeReservation" ADD CONSTRAINT "CloudComputeReservation_amount_check" CHECK (
  "reservedMicroMinor" > 0 AND "cpu" > 0 AND "memoryMiB" > 0
);
ALTER TABLE "ComputeLaunchIntent" ADD CONSTRAINT "ComputeLaunchIntent_active_check" CHECK (
  "activeEnvId" IS NULL OR "activeEnvId" = "envId"
);
ALTER TABLE "ComputeLifecycleEvent" ADD CONSTRAINT "ComputeLifecycleEvent_version_check" CHECK (
  "providerVersion" > 0 AND "attempts" >= 0
);
COMMIT;
