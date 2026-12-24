CREATE TABLE "ComputeLifecycleTransportProbe" (
  "id" TEXT PRIMARY KEY,
  "payloadHash" TEXT NOT NULL,
  "deploymentId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "region" TEXT NOT NULL,
  "clusterArn" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
