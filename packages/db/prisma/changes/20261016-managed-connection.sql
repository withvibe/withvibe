-- Additive. Apply only to an explicitly identified development/staging DB.
ALTER TABLE "Env" ADD COLUMN "managedSizeId" TEXT;
ALTER TABLE "Env" ADD COLUMN "fargateManagedConnection" JSONB;
CREATE TABLE "CloudComputeApproval" (
  "id" TEXT PRIMARY KEY,
  "workspaceId" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "policy" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
