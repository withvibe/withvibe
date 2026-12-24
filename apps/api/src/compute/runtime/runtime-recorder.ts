import type { Task } from "@aws-sdk/client-ecs";
import type { PrismaClient } from "@withvibe/db";
import { providerFacts, type RuntimeIdentity } from "./runtime-observation";

/** Optional infrastructure telemetry. Never imports commercial billing code. */
export class RuntimeRecorder {
  constructor(private readonly client: Pick<InstanceType<typeof PrismaClient>, "computeRuntimeObservation">) {}

  get enabled(): boolean {
    return process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED === "true";
  }

  async observe(
    identity: RuntimeIdentity,
    task: Task,
    verifiedAt = new Date(),
    resolveUncertainty = true
  ): Promise<void> {
    if (!this.enabled || !task.taskArn) return;
    const facts = providerFacts(task);
    const taskArn = task.taskArn;
    const observedAt = new Date();
    if (!Number.isFinite(verifiedAt.getTime()) || verifiedAt > observedAt)
      throw new Error("Invalid provider evidence time");
    // Callers can supply a Prisma intent row (a structural superset). Never
    // spread its taskArn/state/createdAt over the observation or persist them.
    const { envId, workspaceId, deploymentId, destination, region, clusterArn, roleArn, externalId } = identity;
    const immutableIdentity: RuntimeIdentity = {
      envId,
      workspaceId,
      deploymentId,
      destination,
      region,
      clusterArn,
      roleArn,
      externalId,
    };
    // A provider task is the idempotency key, not an env (which can restart).
    // INSERT ON CONFLICT DO NOTHING plus fill-only writes make duplicates/concurrent
    // API replicas safe. Sparse or older observations cannot erase facts.
    await this.client.computeRuntimeObservation.createMany({
      skipDuplicates: true,
      data: {
        taskArn,
        ...immutableIdentity,
        ...facts,
        cpu: task.cpu,
        memory: task.memory,
        lastObservedAt: observedAt,
        lastVerifiedAt: verifiedAt,
      },
    });
    const row = await this.client.computeRuntimeObservation.findUniqueOrThrow({ where: { taskArn } });
    for (const key of Object.keys(immutableIdentity) as (keyof RuntimeIdentity)[]) {
      if (row[key] !== immutableIdentity[key]) throw new Error(`Runtime identity mismatch: ${key}`);
    }
    const snapshot = { ...facts, cpu: task.cpu, memory: task.memory };
    const mergedStart = facts.startedAt ?? row.startedAt;
    const mergedStop = facts.stoppedAt ?? row.stoppedAt;
    if (mergedStart && mergedStop && mergedStop < mergedStart) {
      throw new Error("Provider stop precedes persisted start");
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (value === undefined) continue;
      // Contradictory provider facts need investigation rather than silently
      // changing history that might later have been invoiced.
      const previous = row[key as keyof typeof row];
      if (previous !== null && !sameFact(previous, value)) {
        throw new Error(`Conflicting runtime fact: ${key}`);
      }
      if (previous !== null) continue;
      await this.client.computeRuntimeObservation.updateMany({
        where: { taskArn, [key]: null },
        data: { [key]: value },
      });
    }
    // Another replica may have filled a previously null field between our
    // read and conditional write. Verify its result rather than accepting a
    // contradictory observation as reconciled.
    const persisted = await this.client.computeRuntimeObservation.findUniqueOrThrow({ where: { taskArn } });
    if (persisted.startedAt && persisted.stoppedAt && persisted.stoppedAt < persisted.startedAt) {
      throw new Error("Conflicting concurrent runtime chronology");
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (value !== undefined && !sameFact(persisted[key as keyof typeof persisted], value)) {
        throw new Error(`Conflicting concurrent runtime fact: ${key}`);
      }
    }
    await this.client.computeRuntimeObservation.updateMany({
      where: { taskArn, lastObservedAt: { lt: observedAt } },
      data: { lastObservedAt: observedAt },
    });
    if (resolveUncertainty)
      await this.client.computeRuntimeObservation.updateMany({
        where: { taskArn, unresolvedSince: { lt: verifiedAt } },
        data: { unresolvedSince: null },
      });
    await this.client.computeRuntimeObservation.updateMany({
      where: { taskArn, lastVerifiedAt: null },
      data: { lastVerifiedAt: verifiedAt },
    });
    await this.client.computeRuntimeObservation.updateMany({
      where: { taskArn, lastVerifiedAt: { lt: verifiedAt } },
      data: { lastVerifiedAt: verifiedAt },
    });
  }

  async markUnresolved(taskArn: string): Promise<void> {
    if (!this.enabled) return;
    await this.client.computeRuntimeObservation.updateMany({
      where: { taskArn, stoppedAt: null, unresolvedSince: null },
      data: { unresolvedSince: new Date() },
    });
  }
}

function sameFact(a: unknown, b: unknown): boolean {
  return a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
}
