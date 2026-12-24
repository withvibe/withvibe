import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ContainerStatus } from "../container-status";
import { ListTasksCommand, DescribeTasksCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import type { AwsComputeConnectionModel as AwsComputeConnection } from "@withvibe/db";
import { PrismaService } from "../../prisma/prisma.service";
import { EnvComputeService } from "../env-compute.service";
import { AwsClientsService } from "./aws-clients.service";
import { TraefikDynamicService } from "./traefik-dynamic.service";
import { diffTasksVsEnvs, isIdle, type LiveTask } from "./fargate-reap-logic";
import { DEPLOYMENT_TAG_KEY, deploymentId } from "./deployment-id";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { ComputeRuntimeService } from "../runtime/compute-runtime.service";
import { ReliableLifecycleService } from "../runtime/reliable-lifecycle.service";
import {
  FargateConnectionResolverService,
  taskBelongsToConnection,
  type FargateResolvedConnection,
} from "./fargate-connection-resolver.service";

/** Prefix FargateDriver stamps on RunTask's `startedBy`, followed by the env id. */
const STARTED_BY_PREFIX = "wv-";

/** Default minutes of no user activity before a sandbox is stopped. */
const DEFAULT_IDLE_MINUTES = 60;

/** How often the idle sweep runs. */
const SWEEP_INTERVAL_MS = 5 * 60_000;

/**
 * Cost control for the `fargate` compute target. Fargate bills per second for
 * as long as a task exists, so a sandbox nobody remembers is a bill nobody
 * authorized. Two jobs:
 *
 *  - **Reconcile at boot** — the DB's view of which envs are running is
 *    process-local state that a restart can desynchronize from ECS in both
 *    directions. A task still RUNNING under an env the DB calls stopped is an
 *    orphan that bills forever; an env the DB calls running whose task is gone
 *    is a lie the UI shows the user. We fix both against live ECS.
 *
 *  - **Idle sweep** — stop running envs whose last user-initiated activity
 *    (EnvComputeService.touchActivity) is older than the timeout.
 *
 * Both only ever touch tasks whose `startedBy` begins with `wv-`: the cluster
 * belongs to the *client's* AWS account and may legitimately run their own
 * workloads, which we must never stop.
 *
 * Tunables: `FARGATE_IDLE_TIMEOUT_MINUTES` (0 disables the sweep — reconcile
 * still runs, since orphans are a correctness problem, not a policy one).
 */
@Injectable()
export class FargateReaperService implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    @InjectPinoLogger(FargateReaperService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly compute: EnvComputeService,
    private readonly aws: AwsClientsService,
    private readonly traefik: TraefikDynamicService,
    private readonly runtime: ComputeRuntimeService,
    private readonly lifecycle: ReliableLifecycleService,
    private readonly connections: FargateConnectionResolverService
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Never let reaper trouble block API startup.
    void this.tick();
    this.timer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS);
    // Don't hold the event loop open on shutdown.
    this.timer.unref?.();
  }

  /**
   * Reconcile, then sweep. Reconcile doesn't only matter at boot — a stop
   * that failed mid-flight, or a task killed outside the platform, strands
   * state at any time. Order matters: reconciling first means the sweep acts
   * on a fresh picture rather than stopping envs AWS already forgot.
   */
  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      try {
        await this.reconcile();
      } catch (err) {
        this.logger.error(`[fargate-reaper] reconcile failed: ${msg(err)}`);
      }
      try {
        await this.sweepIdle();
      } catch (err) {
        this.logger.error(`[fargate-reaper] idle sweep failed: ${msg(err)}`);
      }
    } finally {
      this.ticking = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get idleTimeoutMinutes(): number {
    const raw = process.env.FARGATE_IDLE_TIMEOUT_MINUTES?.trim();
    if (!raw) return DEFAULT_IDLE_MINUTES;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MINUTES;
  }

  // ---------- boot reconcile -------------------------------------------------

  /**
   * Walk every connected client cluster and settle DB-vs-ECS disagreements.
   * Returns counts for logging/tests.
   */
  async reconcile(): Promise<{ orphansStopped: number; envsMarkedStopped: number }> {
    // Historical tasks must be reconciled even after stop cleared Env.taskArn,
    // deletion removed the env, or the workspace disconnected its AWS account.
    await this.reconcileRuntime().catch((err) => {
      this.logger.error(`[runtime] reconciliation failed: ${msg(err)}`);
    });
    const customerConnections = await this.prisma.client.awsComputeConnection.findMany({
      where: { status: "ok" },
    });
    const conns: FargateResolvedConnection[] = customerConnections.map((connection) => ({
      ...connection,
      destination: "byoc",
    }));
    const managedEnvs = await this.prisma.client.env.findMany({
      where: { computeTarget: "fargate", fargateDestination: "managed" },
    });
    const discovered = new Set<string>();
    for (const env of managedEnvs) {
      try {
        const connection = await this.connections.forEnvironment(env.id);
        const key = JSON.stringify([
          connection.workspaceId,
          connection.operatorConfigId,
          connection.clusterArn,
          connection.roleArn,
          connection.externalId,
        ]);
        if (!discovered.has(key)) {
          conns.push(connection);
          discovered.add(key);
        }
      } catch {
        this.logger.error(
          `[fargate-reaper] managed connection snapshot unavailable for env ${env.id}; retained for operator review`
        );
      }
    }
    let orphansStopped = 0;
    let envsMarkedStopped = 0;

    for (const conn of conns) {
      if (!conn.clusterArn || !conn.roleArn || !conn.region) continue;
      let live: Map<string, LiveTask>;
      try {
        live = await this.liveTasksByEnv(conn);
      } catch (err) {
        // An unreachable client account is not our problem to solve here —
        // leave its envs alone rather than mass-flipping them to stopped.
        this.logger.warn(`[fargate-reaper] could not list tasks for workspace ${conn.workspaceId}: ${msg(err)}`);
        continue;
      }

      const envs = await this.prisma.client.env.findMany({
        where: { workspaceId: conn.workspaceId, computeTarget: "fargate", fargateDestination: conn.destination },
        select: {
          id: true,
          containerStatus: true,
          deletedAt: true,
          fargateTaskArn: true,
          fargateManagedConnection: true,
        },
      });
      const { orphanEnvIds, ghostEnvIds, foreignEnvIds } = diffTasksVsEnvs({
        liveTasks: live,
        envs:
          conn.destination === "managed"
            ? envs.filter(
                (env) =>
                  (env.fargateManagedConnection as { configId?: string } | null)?.configId === conn.operatorConfigId
              )
            : envs,
        deploymentId: deploymentId(),
      });
      if (foreignEnvIds.length > 0) {
        this.logger.info(
          `[fargate-reaper] left ${foreignEnvIds.length} task(s) alone - they belong to another withvibe deployment sharing this cluster`
        );
      }

      // ECS says running, we don't → orphan. Bills until stopped.
      for (const envId of orphanEnvIds) {
        const taskArn = live.get(envId)!.taskArn;
        try {
          await this.stopTask(conn, taskArn, "withvibe reaper: orphaned task");
          orphansStopped++;
          this.logger.warn(`[fargate-reaper] stopped orphaned task for env ${envId}`);
          await this.traefik.removeEnvRoutes(envId).catch(() => undefined);
        } catch (err) {
          this.logger.error(`[fargate-reaper] failed to stop orphaned task ${taskArn}: ${msg(err)}`);
        }
      }

      // We say running, ECS doesn't → the task died (spot reclaim, crash,
      // manual stop in the AWS console). Tell the truth in the UI.
      for (const ghostId of ghostEnvIds) {
        if (conn.destination === "managed") {
          // ListTasks absence is not authoritative termination. Keep task pointer
          // and durable launch until lifecycle events/DescribeTasks confirm stoppedAt.
          continue;
        }
        await this.prisma.client.env.update({
          where: { id: ghostId },
          data: {
            containerStatus: ContainerStatus.Stopped,
            containerError: "Task is no longer running in AWS.",
            fargateTaskArn: null,
            fargatePublicIp: null,
            fargateBridgeCert: null,
          },
        });
        await this.traefik.removeEnvRoutes(ghostId).catch(() => undefined);
        envsMarkedStopped++;
      }
      if (ghostEnvIds.length > 0) {
        this.logger.warn(`[fargate-reaper] marked ${ghostEnvIds.length} env(s) stopped — no live task in AWS`);
      }
    }

    if (orphansStopped === 0 && envsMarkedStopped === 0) {
      this.logger.info("[fargate-reaper] reconcile: DB and ECS agree");
    }
    return { orphansStopped, envsMarkedStopped };
  }

  // ---------- idle sweep -----------------------------------------------------

  /** Stop running fargate envs that nobody has touched in `idleTimeoutMinutes`. */
  async sweepIdle(): Promise<number> {
    const minutes = this.idleTimeoutMinutes;
    if (minutes === 0) return 0;
    const cutoff = new Date(Date.now() - minutes * 60_000);

    const candidates = await this.prisma.client.env.findMany({
      where: {
        computeTarget: "fargate",
        // Managed stopping is governed by explicit Cloud reservation/build-draining policy.
        fargateDestination: "byoc",
        containerStatus: ContainerStatus.Running,
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        lastActivityAt: true,
        lastContainerAt: true,
      },
    });

    let stopped = 0;
    for (const env of candidates) {
      if (!isIdle(env, cutoff)) continue;
      try {
        const driver = await this.compute.driverFor(env.id);
        await driver.stopEnvironment(env.id);
        stopped++;
        this.logger.info(`[fargate-reaper] stopping idle env ${env.id} ("${env.title}") — no activity for ${minutes}m`);
      } catch (err) {
        this.logger.error(`[fargate-reaper] failed to stop idle env ${env.id}: ${msg(err)}`);
      }
    }
    return stopped;
  }

  // ---------- AWS helpers ----------------------------------------------------

  /**
   * envId → taskArn for every withvibe-started task currently alive in the
   * connection's cluster. ECS reports a task as RUNNING right up to the moment
   * it stops, and PENDING tasks bill too, so both count as live.
   */
  private async liveTasksByEnv(conn: FargateResolvedConnection): Promise<Map<string, LiveTask>> {
    const { ecs } = this.clients(conn);
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = await ecs.send(
        new ListTasksCommand({
          cluster: conn.clusterArn!,
          desiredStatus: "RUNNING",
          nextToken,
        })
      );
      arns.push(...(page.taskArns ?? []));
      nextToken = page.nextToken;
    } while (nextToken);

    const out = new Map<string, LiveTask>();
    // DescribeTasks caps at 100 per call.
    for (let i = 0; i < arns.length; i += 100) {
      const chunk = arns.slice(i, i + 100);
      const described = await ecs.send(
        new DescribeTasksCommand({
          cluster: conn.clusterArn!,
          tasks: chunk,
          // Tags are not returned unless asked for, and the deployment tag
          // is what keeps us from stopping another control plane's task.
          include: ["TAGS"],
        })
      );
      for (const task of described.tasks ?? []) {
        const startedBy = task.startedBy ?? "";
        // The client's own workloads share this cluster — never touch them.
        if (!startedBy.startsWith(STARTED_BY_PREFIX) || !task.taskArn) continue;
        if (!taskBelongsToConnection(task, conn)) continue;
        const tag = task.tags?.find((t) => t.key === DEPLOYMENT_TAG_KEY)?.value ?? null;
        if (this.runtime.enabled && tag === deploymentId()) {
          const identity = {
            envId: startedBy.slice(STARTED_BY_PREFIX.length),
            workspaceId: conn.workspaceId,
            deploymentId: tag,
            destination: conn.destination,
            region: conn.region!,
            clusterArn: conn.clusterArn!,
            roleArn: conn.roleArn!,
            externalId: conn.externalId,
          };
          await (
            this.lifecycle.enabled
              ? this.lifecycle.journal.observeProviderTask(identity, task)
              : this.runtime.observe(identity, task)
          ).catch((err) => this.logger.error(`[runtime] discovery failed: ${msg(err)}`));
          if (
            this.lifecycle.enabled &&
            (await this.prisma.client.computeLaunchIntent.findFirst({
              where: {
                taskArn: task.taskArn,
                deploymentId: tag,
                cancelRequestedAt: { not: null },
                activeEnvId: { not: null },
              },
              select: { id: true },
            }))
          ) {
            // Explicit user stop/rebuild won a race with an accepted launch.
            // Stop compute only; never purge persistent data here.
            await this.stopTask(conn, task.taskArn, "withvibe: durable user cancellation");
          }
        }
        out.set(startedBy.slice(STARTED_BY_PREFIX.length), {
          taskArn: task.taskArn,
          deploymentId: tag,
        });
      }
    }
    return out;
  }

  /** Never infer termination from ListTasks absence or from a stop request. */
  private async reconcileRuntime(): Promise<void> {
    if (!this.runtime.enabled) return;
    let cursor: string | undefined;
    do {
      const rows = await this.prisma.client.computeRuntimeObservation.findMany({
        where: { deploymentId: deploymentId(), stoppedAt: null },
        orderBy: { taskArn: "asc" },
        take: 100,
        ...(cursor ? { cursor: { taskArn: cursor }, skip: 1 } : {}),
      });
      for (const row of rows) {
        try {
          const { ecs } = this.aws.clientsFor({
            roleArn: row.roleArn,
            externalId: row.externalId,
            region: row.region,
          });
          const result = await ecs.send(
            new DescribeTasksCommand({
              cluster: row.clusterArn,
              tasks: [row.taskArn],
              include: ["TAGS"],
            })
          );
          const task = result.tasks?.find((t) => t.taskArn === row.taskArn);
          if (!task) {
            // ECS retention expired or eventual consistency: retain the open
            // interval for review. Never fabricate chargeable usage.
            await this.runtime.markUnresolved(row.taskArn);
            continue;
          }
          const identity = {
            envId: row.envId,
            workspaceId: row.workspaceId,
            deploymentId: row.deploymentId,
            destination: row.destination,
            region: row.region,
            clusterArn: row.clusterArn,
            roleArn: row.roleArn,
            externalId: row.externalId,
          };
          if (this.lifecycle.enabled) await this.lifecycle.journal.observeProviderTask(identity, task);
          else await this.runtime.observe(identity, task);
        } catch (err) {
          await this.runtime.markUnresolved(row.taskArn);
          this.logger.warn(`[runtime] task ${row.taskArn} needs reconciliation: ${msg(err)}`);
        }
      }
      cursor = rows.length === 100 ? rows[rows.length - 1].taskArn : undefined;
    } while (cursor);
  }

  private async stopTask(conn: AwsComputeConnection, taskArn: string, reason: string): Promise<void> {
    const { ecs } = this.clients(conn);
    await ecs.send(new StopTaskCommand({ cluster: conn.clusterArn!, task: taskArn, reason }));
  }

  private clients(conn: AwsComputeConnection) {
    return this.aws.clientsFor({
      roleArn: conn.roleArn!,
      externalId: conn.externalId,
      region: conn.region!,
    });
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
