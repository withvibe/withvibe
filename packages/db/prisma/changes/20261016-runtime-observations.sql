-- Review/apply explicitly to an existing baseline schema. The repository uses
-- db:push and has no Prisma migration history; do not run migrate deploy on an
-- unbaselined database. This file is not executed by application startup.
BEGIN;
DO $$ BEGIN
  CREATE TYPE "FargateDestination" AS ENUM ('byoc', 'managed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "Env" ADD COLUMN IF NOT EXISTS "fargateDestination" "FargateDestination" NOT NULL DEFAULT 'byoc';
CREATE TABLE IF NOT EXISTS "ComputeRuntimeObservation" (
  "taskArn" TEXT PRIMARY KEY,
  "envId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "deploymentId" TEXT NOT NULL,
  "destination" "FargateDestination" NOT NULL,
  "region" TEXT NOT NULL,
  "clusterArn" TEXT NOT NULL,
  "roleArn" TEXT NOT NULL,
  "externalId" TEXT NOT NULL,
  "cpu" TEXT,
  "memory" TEXT,
  "providerCreatedAt" TIMESTAMP(3),
  "pullStartedAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3),
  "stoppedAt" TIMESTAMP(3),
  "firstObservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastObservedAt" TIMESTAMP(3) NOT NULL,
  "unresolvedSince" TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS "ComputeRuntimeObservation_workspaceId_startedAt_idx" ON "ComputeRuntimeObservation"("workspaceId", "startedAt");
CREATE INDEX IF NOT EXISTS "ComputeRuntimeObservation_deploymentId_stoppedAt_lastObservedAt_idx" ON "ComputeRuntimeObservation"("deploymentId", "stoppedAt", "lastObservedAt");
-- Prisma cannot express this check; preserve it in reviewed schema changes.
DO $$ BEGIN
  ALTER TABLE "ComputeRuntimeObservation" ADD CONSTRAINT "ComputeRuntimeObservation_chronology"
    CHECK ("stoppedAt" >= "startedAt");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
COMMIT;
