import { randomUUID } from "node:crypto";
import { ContainerStatus } from "../container-status";
import type { Prisma, PrismaClient } from "@withvibe/db";
import type { RunTaskCommandInput, RunTaskCommandOutput, Task } from "@aws-sdk/client-ecs";
import { assertByocDestination, type RuntimeIdentity } from "./runtime-observation";
import { digest } from "./lifecycle-event";
import { RuntimeRecorder } from "./runtime-recorder";

// Technical retry windows, not commercial runtime allowances. AWS RunTask
// tokens expire at min(24h, task lifetime + 1h); never replay an old token.
export const LAUNCH_REPLAY_WINDOW_MS = 30 * 60_000;
const CLAIM_MS = 60_000;
export const reliableLifecycleEnabled = () =>
  process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED === "true" &&
  process.env.COMPUTE_RUNTIME_OBSERVATIONS_ENABLED === "true";
export function replayIsSafe(firstSubmittedAt: Date | null, now: Date): boolean {
  return (
    firstSubmittedAt === null ||
    (now.getTime() >= firstSubmittedAt.getTime() &&
      now.getTime() - firstSubmittedAt.getTime() < LAUNCH_REPLAY_WINDOW_MS)
  );
}
export type RunTransport = (identity: RuntimeIdentity, input: RunTaskCommandInput) => Promise<RunTaskCommandOutput>;
type Client = InstanceType<typeof PrismaClient>;
export class ActiveLaunchConflict extends Error {}
export class LaunchCancelled extends Error {}

/** Conservative wall-clock deadline, including provider startup latency. */
export function reservationDeadline(reserve: {
  createdAt: Date;
  reservedMicroMinor: bigint;
  microMinorPerMinute: string;
}): Date {
  const rate = BigInt(reserve.microMinorPerMinute);
  if (rate <= 0n || reserve.reservedMicroMinor <= 0n) throw new Error("Invalid managed reservation rate");
  const duration = (reserve.reservedMicroMinor * 60_000n) / rate;
  if (duration > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid managed reservation duration");
  const deadline = new Date(reserve.createdAt.getTime() + Number(duration));
  if (!Number.isFinite(deadline.getTime())) throw new Error("Invalid managed reservation deadline");
  return deadline;
}

async function assertReservationPolicy(
  tx: Prisma.TransactionClient,
  reserve: { budgetId: string; workspaceId: string; currency: string; createdAt: Date },
  now: Date
) {
  const budget = await tx.cloudComputeBudget.findUnique({ where: { id: reserve.budgetId } });
  if (
    !budget ||
    budget.workspaceId !== reserve.workspaceId ||
    budget.currency !== reserve.currency ||
    budget.periodStart > now ||
    budget.periodEnd <= now ||
    !budget.usageVerifiedAt ||
    budget.usageVerifiedAt > now ||
    now.getTime() - budget.usageVerifiedAt.getTime() > budget.maxUsageAgeMs ||
    budget.maxUsageAgeMs <= 0
  )
    throw new Error("Managed reservation policy stale or unavailable");
  if (budget.reservationDurationMs <= 0 || reserve.createdAt.getTime() + budget.reservationDurationMs <= now.getTime())
    throw new Error("Managed approved reservation duration expired");
}

export class LaunchJournal {
  constructor(
    private readonly db: Client,
    private readonly send: RunTransport,
    private readonly deployment: string
  ) {}

  async hasActiveLaunch(envId: string): Promise<boolean> {
    return (await this.db.computeLaunchIntent.findUnique({ where: { activeEnvId: envId } })) !== null;
  }

  async beginStart(envId: string): Promise<number> {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Env" WHERE "id" = ${envId} FOR UPDATE`;
      const env = await tx.env.findUniqueOrThrow({ where: { id: envId } });
      if (env.deletedAt || !["starting", "building"].includes(env.containerStatus))
        throw new LaunchCancelled("Environment no longer requests launch");
      if (await tx.computeLaunchIntent.findUnique({ where: { activeEnvId: envId } }))
        throw new ActiveLaunchConflict("Active launch already exists");
      const row = await tx.computeEnvLifecycle.upsert({
        where: { envId },
        create: { envId, generation: 1, desired: "running" },
        update: { generation: { increment: 1 }, desired: "running" },
      });
      return row.generation;
    });
  }

  async requestStop(envId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Env" WHERE "id" = ${envId} FOR UPDATE`;
      await tx.computeEnvLifecycle.upsert({
        where: { envId },
        create: { envId, generation: 1, desired: "stopped" },
        update: { generation: { increment: 1 }, desired: "stopped" },
      });
      await tx.computeLaunchIntent.updateMany({
        where: { activeEnvId: envId },
        data: { cancelRequestedAt: new Date() },
      });
      await tx.computeLaunchIntent.updateMany({
        where: { activeEnvId: envId, firstSubmittedAt: null },
        data: { state: "cancelled", activeEnvId: null },
      });
    });
  }

  async isCancelled(id: string): Promise<boolean> {
    const intent = await this.db.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
    const lifecycle = await this.db.computeEnvLifecycle.findUnique({ where: { envId: intent.envId } });
    return (
      Boolean(intent.cancelRequestedAt) ||
      lifecycle?.desired !== "running" ||
      lifecycle.generation !== intent.generation
    );
  }

  async publishRunning(id: string): Promise<boolean> {
    const intent = await this.db.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Env" WHERE "id" = ${intent.envId} FOR UPDATE`;
      const env = await tx.env.findUniqueOrThrow({ where: { id: intent.envId } });
      const current = await tx.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
      const lifecycle = await tx.computeEnvLifecycle.findUnique({ where: { envId: intent.envId } });
      if (
        env.deletedAt ||
        !["starting", "building"].includes(env.containerStatus) ||
        current.cancelRequestedAt ||
        lifecycle?.desired !== "running" ||
        lifecycle.generation !== current.generation
      )
        return false;
      await tx.env.update({
        where: { id: intent.envId },
        data: { containerStatus: ContainerStatus.Running, lastContainerAt: new Date(), containerError: null },
      });
      return true;
    });
  }

  async prepare(
    identity: RuntimeIdentity,
    input: RunTaskCommandInput,
    bridgeCert: string,
    generation: number,
    reservationId?: string,
    managedResources?: { cpu: number; memoryMiB: number }
  ): Promise<string> {
    if (identity.destination !== "managed") assertByocDestination(identity.destination);
    if (identity.destination === "byoc" && reservationId) throw new Error("BYOC cannot bind a compute reservation");
    if (identity.deploymentId !== this.deployment || this.deployment === "unknown")
      throw new Error("Stable launch deployment identity required");
    if (
      input.count !== 1 ||
      input.cluster !== identity.clusterArn ||
      !input.taskDefinition ||
      input.overrides ||
      input.clientToken
    )
      throw new Error("Invalid journal launch parameters");
    const id = randomUUID();
    const request = { ...input, clientToken: id };
    const payload = JSON.stringify(request);
    // Committed BEFORE calling AWS. Unique activeEnvId is the cross-replica
    // guard against a second launch while acceptance of the first is unknown.
    try {
      await this.db.$transaction(async (tx) => {
        if (identity.destination === "managed") {
          await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`cloud-budget:${identity.workspaceId}`}, 0))`;
          if (!reservationId || !managedResources)
            throw new Error("Managed launch requires approved reservation and resource snapshot");
          const reserve = await tx.cloudComputeReservation.findUnique({ where: { id: reservationId } });
          if (
            !reserve ||
            reserve.workspaceId !== identity.workspaceId ||
            reserve.envId !== identity.envId ||
            reserve.settledAt ||
            reserve.launchIntentId ||
            reserve.cpu !== managedResources.cpu ||
            reserve.memoryMiB !== managedResources.memoryMiB
          )
            throw new Error("Managed reservation identity or resource mismatch");
          if (reservationDeadline(reserve) <= new Date()) throw new Error("Managed reservation expired before launch");
          await assertReservationPolicy(tx, reserve, new Date());
        }
        await tx.$queryRaw`SELECT "id" FROM "Env" WHERE "id" = ${identity.envId} FOR UPDATE`;
        const env = await tx.env.findUniqueOrThrow({ where: { id: identity.envId } });
        if (
          identity.destination === "managed" &&
          (env.computeTarget !== "fargate" || env.fargateDestination !== "managed")
        )
          throw new Error("Managed environment destination mismatch");
        const lifecycle = await tx.computeEnvLifecycle.findUnique({ where: { envId: identity.envId } });
        if (
          env.deletedAt ||
          env.workspaceId !== identity.workspaceId ||
          !["starting", "building"].includes(env.containerStatus) ||
          lifecycle?.desired !== "running" ||
          lifecycle.generation !== generation
        )
          throw new LaunchCancelled("Launch generation was cancelled or superseded");
        await tx.computeLaunchIntent.create({
          data: {
            id,
            ...identity,
            generation,
            activeEnvId: identity.envId,
            taskDefinitionArn: input.taskDefinition!,
            runInput: JSON.parse(payload) as Prisma.InputJsonValue,
            requestHash: digest(canonicalJson(request)),
            bridgeCert,
          },
        });
        if (identity.destination === "managed")
          await tx.cloudComputeReservation.update({ where: { id: reservationId! }, data: { launchIntentId: id } });
      });
    } catch (err) {
      if (await this.hasActiveLaunch(identity.envId))
        throw new ActiveLaunchConflict(
          "Active launch already exists; await authoritative stop/reconciliation before starting again"
        );
      throw err;
    }
    return id;
  }

  async submit(id: string): Promise<RunTaskCommandOutput> {
    const now = new Date();
    const identity = await this.db.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
    const intent = await this.db.$transaction(async (tx) => {
      if (identity.destination === "managed")
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${`cloud-budget:${identity.workspaceId}`}, 0))`;
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT "id" FROM "ComputeLaunchIntent" WHERE "id" = ${id} FOR UPDATE`;
      if (!locked.length) throw new Error("Unknown launch intent");
      const row = await tx.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
      if (row.deploymentId !== this.deployment) throw new Error("Foreign launch intent");
      if (row.destination === "managed") {
        const reserve = await tx.cloudComputeReservation.findUnique({ where: { launchIntentId: id } });
        if (
          !reserve ||
          reserve.workspaceId !== row.workspaceId ||
          reserve.envId !== row.envId ||
          reserve.settledAt ||
          reservationDeadline(reserve) <= now
        )
          throw new Error("Managed launch reservation unavailable or expired");
        await assertReservationPolicy(tx, reserve, now);
      } else assertByocDestination(row.destination);
      const env = await tx.env.findUnique({ where: { id: row.envId } });
      const lifecycle = await tx.computeEnvLifecycle.findUnique({ where: { envId: row.envId } });
      if (
        !env ||
        env.deletedAt ||
        !["starting", "building"].includes(env.containerStatus) ||
        row.cancelRequestedAt ||
        lifecycle?.desired !== "running" ||
        lifecycle.generation !== row.generation
      ) {
        await tx.computeLaunchIntent.update({
          where: { id },
          data: {
            state: "cancelled",
            cancelRequestedAt: row.cancelRequestedAt ?? now,
            ...(row.firstSubmittedAt ? {} : { activeEnvId: null }),
          },
        });
        return null;
      }
      if (!["prepared", "submitting", "uncertain"].includes(row.state))
        throw new Error(`Launch is ${row.state}; no replay`);
      if (row.leaseUntil && row.leaseUntil > now) throw new Error("Launch submission already claimed");
      if (!replayIsSafe(row.firstSubmittedAt, now)) {
        await tx.computeLaunchIntent.update({
          where: { id },
          data: {
            state: "review",
            leaseUntil: null,
            lastError: "Idempotency replay window elapsed; reconcile without relaunching",
          },
        });
        return null;
      }
      return tx.computeLaunchIntent.update({
        where: { id },
        data: {
          state: "submitting",
          attempts: { increment: 1 },
          firstSubmittedAt: row.firstSubmittedAt ?? now,
          leaseUntil: new Date(now.getTime() + CLAIM_MS),
        },
      });
    });
    if (!intent) throw new LaunchCancelled("Launch cancelled or requires operator reconciliation; no replay");
    // JSONB changes object key order. Compare canonical parameter data rather
    // than serialization order. Persisted request is always reused verbatim.
    const input = intent.runInput as unknown as RunTaskCommandInput;
    if (
      digest(canonicalJson(input)) !== intent.requestHash ||
      input.clientToken !== intent.id ||
      input.taskDefinition !== intent.taskDefinitionArn ||
      input.cluster !== intent.clusterArn ||
      input.count !== 1
    )
      throw new Error("Launch request identity corrupted");
    try {
      const result = await this.send(intent, input);
      const taskArn = result.tasks?.[0]?.taskArn;
      if (!taskArn) {
        if (result.failures?.length) {
          await this.db.computeLaunchIntent.updateMany({
            where: { id, taskArn: null, state: "submitting" },
            data: {
              state: "failed",
              activeEnvId: null,
              leaseUntil: null,
              lastError: "AWS returned launch failures without a task",
            },
          });
        } else throw new Error("RunTask returned neither a task nor a definitive failure");
      } else {
        await this.db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "ComputeLaunchIntent" WHERE "id" = ${id} FOR UPDATE`;
          const current = await tx.computeLaunchIntent.findUniqueOrThrow({ where: { id } });
          if (current.taskArn && current.taskArn !== taskArn) throw new Error("Launch task identity conflict");
          await tx.computeLaunchIntent.update({
            where: { id },
            data: {
              taskArn,
              leaseUntil: null,
              ...(current.state === "complete"
                ? {}
                : { state: current.cancelRequestedAt ? "cancelling" : "submitted" }),
            },
          });
        });
      }
      return result;
    } catch (err) {
      // Timeouts/5xx/connection loss do NOT prove AWS refused the task.
      await this.db.computeLaunchIntent.updateMany({
        where: { id, state: "submitting" },
        data: {
          state: "uncertain",
          lastError: "AWS submission outcome unknown; retry same intent or reconcile events",
        },
      });
      throw err;
    }
  }

  /** Trusted DescribeTasks recovery, including accepted-but-response-lost tasks.
   * Caller must already scope AWS credentials/tags to this deployment.
   */
  async observeProviderTask(identity: RuntimeIdentity, task: Task): Promise<void> {
    const intent = task.taskDefinitionArn
      ? await this.db.computeLaunchIntent.findUnique({ where: { taskDefinitionArn: task.taskDefinitionArn } })
      : null;
    if (!intent) {
      await new RuntimeRecorder(this.db).observe(identity, task); // Legacy diagnostic task.
      return;
    }
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ComputeLaunchIntent" WHERE "id" = ${intent.id} FOR UPDATE`;
      const current = await tx.computeLaunchIntent.findUniqueOrThrow({ where: { id: intent.id } });
      for (const key of [
        "envId",
        "workspaceId",
        "deploymentId",
        "destination",
        "region",
        "clusterArn",
        "roleArn",
        "externalId",
      ] as const) {
        if (identity[key] !== current[key]) throw new Error("Provider observation launch identity mismatch");
      }
      if (
        current.deploymentId !== this.deployment ||
        !task.taskArn ||
        (current.taskArn && current.taskArn !== task.taskArn)
      )
        throw new Error("Provider observation task mismatch");
      await new RuntimeRecorder(tx).observe(identity, task);
      const observation = await tx.computeRuntimeObservation.findUniqueOrThrow({ where: { taskArn: task.taskArn } });
      await tx.computeLaunchIntent.update({
        where: { id: current.id },
        data: {
          taskArn: observation.taskArn,
          state: observation.stoppedAt ? "complete" : current.cancelRequestedAt ? "cancelling" : "submitted",
          ...(observation.stoppedAt ? { activeEnvId: null } : {}),
          leaseUntil: null,
        },
      });
    });
  }

  /** Restart recovery never sends a request after deletion, stop or expiry. */
  async recover(): Promise<void> {
    const rows = await this.db.computeLaunchIntent.findMany({
      where: {
        deploymentId: this.deployment,
        state: { in: ["prepared", "submitting", "uncertain"] },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      },
      orderBy: { createdAt: "asc" },
      take: 20,
    });
    for (const row of rows) {
      const env = await this.db.env.findUnique({
        where: { id: row.envId },
        select: { deletedAt: true, containerStatus: true },
      });
      if (!env || env.deletedAt || !["starting", "building"].includes(env.containerStatus)) {
        await this.db.computeLaunchIntent.updateMany({
          where: { id: row.id, state: { in: ["prepared", "submitting", "uncertain"] } },
          data: {
            state: "review",
            lastError: "Environment no longer requests launch; reconcile existing resources only",
          },
        });
        continue;
      }
      if (!replayIsSafe(row.firstSubmittedAt, new Date())) {
        await this.db.computeLaunchIntent.updateMany({
          where: { id: row.id, state: { in: ["prepared", "submitting", "uncertain"] } },
          data: {
            state: "review",
            lastError: "Replay window elapsed; await lifecycle evidence, never create another task",
          },
        });
      }
      // Do not create resources from a background recovery timer. The inbox
      // binds an already accepted task to this intent after a lost response.
      // An explicit operator retry can call submit(id) within the safe window
      // with exactly the persisted clientToken/parameters (no new intent).
    }
  }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
