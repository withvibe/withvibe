import type { FargateDestination } from "@withvibe/db";
import type { Task } from "@aws-sdk/client-ecs";

export interface RuntimeIdentity {
  envId: string;
  workspaceId: string;
  deploymentId: string;
  destination: FargateDestination;
  region: string;
  clusterArn: string;
  roleArn: string;
  externalId: string;
}

/** Only provider timestamps are facts. API status and browser activity are not. */
export function providerFacts(task: Task) {
  const fields = {
    providerCreatedAt: task.createdAt,
    pullStartedAt: task.pullStartedAt,
    startedAt: task.startedAt,
    stoppedAt: task.stoppedAt,
  };
  for (const [name, date] of Object.entries(fields)) {
    if (date && !Number.isFinite(date.getTime())) {
      throw new Error(`Invalid provider timestamp: ${name}`);
    }
  }
  if (task.startedAt && task.stoppedAt && task.stoppedAt < task.startedAt) {
    throw new Error("Provider stop precedes start");
  }
  return fields;
}

/** Half-open UTC period intersection. Fractional minutes; no per-poll rounding. */
export function runtimeInPeriod(args: {
  startedAt: Date | null;
  stoppedAt: Date | null;
  periodStart: Date;
  periodEnd: Date;
  asOf: Date;
  unresolvedSince?: Date | null;
}): { milliseconds: number; minutes: number; provisional: boolean; unresolved: boolean } {
  const { startedAt, stoppedAt, periodStart, periodEnd, asOf } = args;
  for (const date of [startedAt, stoppedAt, periodStart, periodEnd, asOf]) {
    if (date && !Number.isFinite(date.getTime())) throw new Error("Invalid runtime date");
  }
  if (periodEnd <= periodStart) throw new Error("Invalid usage period");
  if (startedAt && stoppedAt && stoppedAt < startedAt) throw new Error("Stop precedes start");
  const unresolved = Boolean(args.unresolvedSince) || (!startedAt && !stoppedAt);
  const end = Math.min((stoppedAt ?? asOf).getTime(), asOf.getTime(), periodEnd.getTime());
  const start = Math.max(startedAt?.getTime() ?? end, periodStart.getTime());
  const milliseconds = Math.max(0, end - start);
  return {
    milliseconds,
    minutes: milliseconds / 60_000,
    provisional: !stoppedAt || unresolved,
    unresolved,
  };
}

/** Managed account routing cannot fall through to a customer's AWS connection. */
export function assertByocDestination(destination: string): void {
  if (destination !== "byoc") {
    throw new Error(
      "Managed Fargate is not enabled: payment, budget admission and managed account routing are required."
    );
  }
}
