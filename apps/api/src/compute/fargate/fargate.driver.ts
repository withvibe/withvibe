import { BadRequestException, Injectable, Inject, Optional } from "@nestjs/common";
import { ContainerStatus } from "../container-status";
import type { EnvModel, Prisma } from "@withvibe/db";
import {
  RegisterTaskDefinitionCommand,
  RunTaskCommand,
  StopTaskCommand,
  DescribeTasksCommand,
  ExecuteCommandCommand,
  type Task,
  type RunTaskCommandInput,
} from "@aws-sdk/client-ecs";
import * as pty from "node-pty";
import { DescribeNetworkInterfacesCommand } from "@aws-sdk/client-ec2";
import {
  GetLogEventsCommand,
  FilterLogEventsCommand,
  DescribeLogStreamsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { PrismaService } from "../../prisma/prisma.service";
import { DockerService } from "../../docker/docker.service";
import { EnvLogBufferService } from "../env-log-buffer.service";
import { AwsClientsService } from "./aws-clients.service";
import {
  FargateConnectionResolverService,
  taskBelongsToConnection,
  type FargateResolvedConnection,
} from "./fargate-connection-resolver.service";
import {
  MANAGED_FARGATE_ADMISSION,
  type ManagedFargateAdmission,
  type ManagedFargateGrant,
} from "./managed-fargate-admission";
import { TraefikDynamicService } from "./traefik-dynamic.service";
import { EfsStorageService } from "./efs-storage.service";
import { GitProxyService } from "../../git-proxy/git-proxy.service";
import { SandboxReposService } from "./sandbox-repos.service";
import { DEPLOYMENT_TAG_KEY, deploymentId } from "./deployment-id";
import { FargateExecService } from "./fargate-exec.service";
import { ComposeTranslateError } from "./compose-to-taskdef";
import { FargateTaskAssembler } from "./fargate-task-assembly";
import type {
  EnvComputeDriver,
  EnvContainersResult,
  LogStreamHandle,
  ServiceLifecycleAction,
  ServiceLogsResult,
  ShellSession,
} from "../env-compute-driver";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { ComputeRuntimeService } from "../runtime/compute-runtime.service";
import { ReliableLifecycleService } from "../runtime/reliable-lifecycle.service";
import { ActiveLaunchConflict, LaunchCancelled } from "../runtime/launch-journal";

/** How long to wait for a RunTask'd task to reach RUNNING + get an IP. */
const START_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 4_000;

/**
 * The `fargate` compute target: the env's compose file is translated into a
 * single ECS task definition and run on the CLIENT account's cluster (see
 * AwsConnectionService / infra/aws/withvibe-client-compute.cfn.yaml). All
 * control-plane traffic is AWS API calls under the client's
 * withvibe-platform-access role — the platform needs no network path into
 * the client VPC except the task's SG-guarded public IP (Phase 2 routing).
 *
 * Lifecycle output lands in the same EnvLogBufferService the local driver
 * uses, so the UI log panel and the agent's get_env_logs behave identically.
 */
@Injectable()
export class FargateDriver implements EnvComputeDriver {
  readonly target = "fargate" as const;

  /** In-task exec via the TLS bridge — repos/filesystem live inside the task. */
  get sandboxExec() {
    return this.bridge;
  }

  constructor(
    @InjectPinoLogger(FargateDriver.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly docker: DockerService,
    private readonly logBuffer: EnvLogBufferService,
    private readonly aws: AwsClientsService,
    private readonly connections: FargateConnectionResolverService,
    private readonly traefik: TraefikDynamicService,
    private readonly efs: EfsStorageService,
    private readonly bridge: FargateExecService,
    private readonly gitProxy: GitProxyService,
    private readonly sandboxRepos: SandboxReposService,
    private readonly runtime: ComputeRuntimeService,
    private readonly lifecycle: ReliableLifecycleService,
    @Optional() @Inject(MANAGED_FARGATE_ADMISSION) private readonly managedAdmission?: ManagedFargateAdmission
  ) {
    this.assembly = new FargateTaskAssembler(prisma, docker, efs, bridge, gitProxy, sandboxRepos);
  }

  /** Private, stateless internal module: builds the register-ready task definition for startBg. */
  private readonly assembly: FargateTaskAssembler;

  // ---------- lifecycle ------------------------------------------------------

  async startEnvironment(envId: string): Promise<void> {
    await this.assertDestination(envId);
    await this.assertNoActiveLaunch(envId);
    const grant = await this.admitManaged(envId, "start");
    try {
      await this.setStatus(envId, ContainerStatus.Starting, { error: null });
      const generation = this.lifecycle.enabled ? await this.lifecycle.journal.beginStart(envId) : undefined;
      void this.startBg(envId, generation, grant);
    } catch (error) {
      if (grant) await this.managedAdmission?.cancelBeforeLaunch({ reservationId: grant.reservationId });
      throw error;
    }
  }

  async stopEnvironment(
    envId: string,
    // `purgeVolumes` is the DELETE path. A plain stop must leave EFS-backed
    // storage alone — that is the whole point of it — but deleting the env
    // should take its access points (and so its data) with it, or a workspace
    // accumulates orphaned directories nobody can reach.
    options: { purgeVolumes?: boolean } = {}
  ): Promise<void> {
    const env = await this.prisma.client.env.findUniqueOrThrow({
      where: { id: envId },
      select: { fargateDestination: true },
    });
    await this.setStatus(envId, ContainerStatus.Stopping, { error: null });
    if (this.lifecycle.enabled) await this.lifecycle.journal.requestStop(envId);
    void this.stopBg(envId, {
      purgeVolumes: options.purgeVolumes === true,
      waitForTermination: env.fargateDestination === "managed",
    }).catch((error) => this.logger.error(`[fargate] stop requires operator review: ${this.errMsg(error)}`));
  }

  async rebuildEnvironment(envId: string): Promise<void> {
    await this.assertDestination(envId);
    // Validate prerequisites before interrupting the old task. Reserving now
    // would collide with that task's unsettled reservation for this env.
    await this.preflightManaged(envId, "rebuild");
    // Images-only: "rebuild" = stop the task and run a fresh one (which
    // re-registers the task definition and re-pulls image tags).
    await this.setStatus(envId, ContainerStatus.Building, { error: null });
    if (this.lifecycle.enabled) await this.lifecycle.journal.requestStop(envId);
    let expectedGeneration = this.lifecycle.enabled
      ? (await this.prisma.client.computeEnvLifecycle.findUnique({ where: { envId } }))?.generation
      : undefined;
    void (async () => {
      let enteredStart = false;
      let grant: ManagedFargateGrant | undefined;
      try {
        await this.stopBg(envId, { silent: true, waitForTermination: this.lifecycle.enabled });
        // STOPPED observation settles the old interval/reservation before fresh admission.
        grant = await this.admitManaged(envId, "rebuild");
        const generation = this.lifecycle.enabled ? await this.lifecycle.journal.beginStart(envId) : undefined;
        expectedGeneration = generation;
        enteredStart = true;
        await this.startBg(envId, generation, grant);
      } catch (err) {
        if (grant && !enteredStart)
          await this.managedAdmission?.cancelBeforeLaunch({ reservationId: grant.reservationId });
        if (err instanceof LaunchCancelled || err instanceof ActiveLaunchConflict) return;
        // A rebuild that is no longer the Building one (a newer start/rebuild
        // won) must not mark the winner errored.
        await this.withCurrentLaunchGuard(
          envId,
          {
            stillCurrent: (current) => current.containerStatus === ContainerStatus.Building,
            expectedGeneration,
          },
          async (tx) => {
            const message = `rebuild failed: ${this.errMsg(err)}`;
            this.logger.error(`[fargate] env ${envId}: ${message}`);
            this.logBuffer.push(envId, `[fargate] ERROR: ${message}\n`);
            await tx.env.update({
              where: { id: envId },
              data: { containerStatus: ContainerStatus.Error, lastContainerAt: new Date(), containerError: message },
            });
          }
        );
      }
    })();
  }

  async serviceAction(_envId: string, service: string, action: ServiceLifecycleAction): Promise<void> {
    throw new BadRequestException(
      `Per-service ${action} isn't supported on Fargate envs — containers live and die with the task. ` +
        `Use env-level stop/start/rebuild instead (service: ${service}).`
    );
  }

  private async startBg(envId: string, generation?: number, grant?: ManagedFargateGrant): Promise<void> {
    this.logBuffer.clear(envId);
    const log = (line: string) => this.logBuffer.push(envId, line);
    let launchIntentId: string | undefined;
    try {
      const env = await this.prisma.client.env.findUnique({
        where: { id: envId },
        select: { workspaceId: true, routingBaseDomain: true, fargateDestination: true },
      });
      if (!env) throw new Error("Environment not found");
      if (env.fargateDestination === "managed" && (!grant || !this.lifecycle.enabled))
        throw new Error("Managed launch requires durable admission");
      const conn = await this.connections.forEnvironment(envId);

      // Build the register-ready task definition (compose translate, EFS
      // access points, repo-init + runner containers, managed resource
      // binding) — see FargateTaskAssembler. From here on, only the launch
      // state machine remains.
      const assembly = await this.assembly.assemble({ envId, workspaceId: env.workspaceId, conn, grant, log });
      if (!assembly.ok) {
        await this.fail(envId, assembly.failureMessage);
        return;
      }
      const { taskDefinition, servicePorts, clonesInTask, bridgeCert } = assembly;

      const { ecs } = this.clients(conn);
      const registered = await ecs.send(new RegisterTaskDefinitionCommand(taskDefinition));
      const taskDefArn = registered.taskDefinition?.taskDefinitionArn;
      if (!taskDefArn) throw new Error("RegisterTaskDefinition returned no ARN");
      log(`[fargate] task definition ${taskDefArn.split("/").pop()}\n`);

      const subnets = JSON.parse(conn.subnetIds!) as string[];
      const runInput: RunTaskCommandInput = {
        cluster: conn.clusterArn!,
        taskDefinition: taskDefArn,
        count: 1,
        launchType: "FARGATE",
        enableExecuteCommand: true,
        startedBy: this.startedBy(envId),
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets,
            securityGroups: [
              conn.securityGroupId!,
              ...(conn.destination === "managed" ? (conn.additionalSecurityGroupIds ?? []) : []),
            ],
            assignPublicIp: conn.assignPublicIp ?? "ENABLED",
          },
        },
        tags: [
          { key: "withvibe-env", value: envId },
          // Which control plane owns this task. The reaper refuses to stop
          // a task tagged for a different deployment — see deployment-id.ts.
          { key: DEPLOYMENT_TAG_KEY, value: deploymentId() },
          { key: "withvibe-workspace", value: env.workspaceId },
          { key: "withvibe-destination", value: conn.destination },
          ...(conn.operatorConfigId ? [{ key: "withvibe-managed-config", value: conn.operatorConfigId }] : []),
        ],
      };
      if (this.lifecycle.enabled)
        launchIntentId = await this.lifecycle.journal.prepare(
          {
            envId,
            workspaceId: env.workspaceId,
            deploymentId: deploymentId(),
            destination: conn.destination,
            region: conn.region!,
            clusterArn: conn.clusterArn!,
            roleArn: conn.roleArn!,
            externalId: conn.externalId,
          },
          runInput,
          bridgeCert,
          generation!,
          grant?.reservationId,
          grant ? { cpu: Number(taskDefinition.cpu), memoryMiB: Number(taskDefinition.memory) } : undefined
        );
      const run = launchIntentId
        ? await this.lifecycle.journal.submit(launchIntentId)
        : await ecs.send(new RunTaskCommand(runInput));
      const failure = run.failures?.[0];
      if (failure) {
        throw new Error(`RunTask failed: ${failure.reason} ${failure.detail ?? ""}`);
      }
      const taskArn = run.tasks?.[0]?.taskArn;
      if (!taskArn) throw new Error("RunTask returned no task");
      if (launchIntentId && (await this.lifecycle.journal.isCancelled(launchIntentId))) {
        await ecs.send(
          new StopTaskCommand({
            cluster: conn.clusterArn!,
            task: taskArn,
            reason: "withvibe: launch cancelled by lifecycle action",
          })
        );
        return;
      }
      await this.observeTask(conn, run.tasks![0]);
      await this.prisma.client.env.update({
        where: { id: envId },
        data: { fargateTaskArn: taskArn, fargateBridgeCert: bridgeCert },
      });
      log(`[fargate] task started: ${taskArn.split("/").pop()}\n`);

      // Wait for RUNNING + the ENI's public IP.
      const deadline = Date.now() + START_TIMEOUT_MS;
      let lastStatus = "";
      while (Date.now() < deadline) {
        if (launchIntentId && (await this.lifecycle.journal.isCancelled(launchIntentId))) {
          await ecs.send(
            new StopTaskCommand({
              cluster: conn.clusterArn!,
              task: taskArn,
              reason: "withvibe: launch cancelled by lifecycle action",
            })
          );
          return;
        }
        const task = await this.describeTask(conn, taskArn);
        const status = task?.lastStatus ?? "UNKNOWN";
        if (status !== lastStatus) {
          lastStatus = status;
          log(`[fargate] task status: ${status}\n`);
        }
        if (status === "RUNNING") {
          const publicIp = await this.resolvePublicIp(conn, task!);
          if (launchIntentId && (await this.lifecycle.journal.isCancelled(launchIntentId))) {
            await ecs.send(
              new StopTaskCommand({
                cluster: conn.clusterArn!,
                task: taskArn,
                reason: "withvibe: launch cancelled before readiness",
              })
            );
            return;
          }
          await this.prisma.client.env.update({
            where: { id: envId },
            data: { fargatePublicIp: publicIp },
          });
          if (publicIp) log(`[fargate] task public IP: ${publicIp}\n`);
          // Publish Traefik routes (file provider) so the env gets the same
          // stable `<svc>-<short>.<base>` URLs local subdomain envs get. The
          // task IP changes on every start; the hostnames never do.
          if (publicIp && env.routingBaseDomain) {
            const urls = await this.traefik.publishEnvRoutes({
              envId,
              baseDomain: env.routingBaseDomain,
              taskIp: publicIp,
              servicePorts,
            });
            if (Object.keys(urls).length > 0) {
              await this.prisma.client.env.update({
                where: { id: envId },
                data: { serviceUrls: urls },
              });
              for (const [svc, url] of Object.entries(urls)) {
                log(`[fargate] route: ${svc} → ${url}\n`);
              }
            }
          }
          // Repositories are cloned by the task itself, from the git proxy —
          // see SandboxReposService. Normally that happens in the init
          // container, which has already finished by the time the task reports
          // RUNNING; re-running the same script here would mean a second fetch
          // of every repo on every start. This is the fallback for the case
          // where no init container could be added (a stack with no EFS, or an
          // env whose repos could not be planned), where it is still worth
          // trying and still deliberately non-fatal.
          if (!clonesInTask) await this.sandboxRepos.bootstrap(envId, log);

          if (launchIntentId) {
            if (!(await this.lifecycle.journal.publishRunning(launchIntentId))) {
              await this.traefik.removeEnvRoutes(envId);
              await ecs.send(
                new StopTaskCommand({
                  cluster: conn.clusterArn!,
                  task: taskArn,
                  reason: "withvibe: lifecycle changed during readiness",
                })
              );
              return;
            }
          } else await this.setStatus(envId, ContainerStatus.Running, { error: null });
          log(`[fargate] env is running\n`);
          return;
        }
        if (status === "STOPPED" || status === "DELETED") {
          const reason =
            task?.stoppedReason ||
            task?.containers
              ?.map((c) => c.reason)
              .filter(Boolean)
              .join("; ") ||
            "task stopped before reaching RUNNING";
          throw new Error(reason);
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
      throw new Error(`task did not reach RUNNING within ${Math.round(START_TIMEOUT_MS / 60000)} minutes`);
    } catch (err) {
      if (
        err instanceof ActiveLaunchConflict ||
        err instanceof LaunchCancelled ||
        (launchIntentId && (await this.lifecycle.journal.isCancelled(launchIntentId)))
      ) {
        // Another API replica won the unique launch slot. Do not mark the
        // winning env errored (the reaper would stop its valid task).
        log(`[fargate] ${this.errMsg(err)}\n`);
        return;
      }
      const msg = err instanceof ComposeTranslateError ? err.message : `Fargate start failed: ${this.errMsg(err)}`;
      // Never leave a route pointing at a task that failed to come up.
      await this.traefik.removeEnvRoutes(envId);
      await this.fail(envId, msg);
    } finally {
      if (grant && !launchIntentId)
        await this.managedAdmission?.cancelBeforeLaunch({ reservationId: grant.reservationId });
    }
  }

  private async stopBg(
    envId: string,
    opts: { silent?: boolean; purgeVolumes?: boolean; waitForTermination?: boolean } = {}
  ): Promise<void> {
    const log = (line: string) => this.logBuffer.push(envId, line);
    let originalTaskArn: string | null | undefined;
    let originalGeneration: number | undefined;
    let originalStatus: string | undefined;
    try {
      const env = await this.prisma.client.env.findUnique({
        where: { id: envId },
        select: { workspaceId: true, fargateTaskArn: true, containerStatus: true },
      });
      originalTaskArn = env?.fargateTaskArn;
      originalStatus = env?.containerStatus;
      if (this.lifecycle.enabled)
        originalGeneration = (await this.prisma.client.computeEnvLifecycle.findUnique({ where: { envId } }))
          ?.generation;
      if (env?.fargateTaskArn) {
        const conn = await this.connections.forEnvironment(envId);
        const { ecs } = this.clients(conn);
        log(`[fargate] stopping task ${env.fargateTaskArn.split("/").pop()}\n`);
        await ecs
          .send(
            new StopTaskCommand({
              cluster: conn.clusterArn!,
              task: env.fargateTaskArn,
              reason: "withvibe stop",
            })
          )
          .catch((err) => {
            if (opts.waitForTermination) throw err;
            // Already stopped / gone is fine.
            this.logger.warn(`[fargate] StopTask(${envId}): ${this.errMsg(err)}`);
          });
        if (opts.waitForTermination) {
          const deadline = Date.now() + START_TIMEOUT_MS;
          let confirmed = false;
          while (Date.now() < deadline) {
            const task = await this.describeTask(conn, env.fargateTaskArn);
            if (task?.stoppedAt) {
              confirmed = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          }
          if (!confirmed)
            throw new Error(
              "Rebuild awaits authoritative AWS termination; existing launch retained for reconciliation"
            );
        }
      }
      // Cleanup shares beginStart's Env row lock. Recheck task identity and
      // lifecycle generation after AWS confirmation so an old stop cannot erase
      // a new task or a newer launch which has not published its pointer yet.
      const cleaned = await this.withCurrentLaunchGuard(
        envId,
        {
          stillCurrent: (current) =>
            originalTaskArn !== undefined &&
            current.fargateTaskArn === originalTaskArn &&
            current.containerStatus === originalStatus,
          expectedGeneration: originalGeneration,
        },
        async (tx) => {
          if (opts.purgeVolumes && env) {
            try {
              const conn = await this.connections.forEnvironment(envId);
              const n = await this.efs.deleteForEnv(conn, envId);
              if (n > 0) log(`[fargate] removed ${n} persistent volume(s)\n`);
            } catch (err) {
              // Never let storage cleanup block a delete; retain leftover data for review.
              this.logger.warn(`[fargate] purge volumes for ${envId}: ${this.errMsg(err)}`);
            }
          }
          // serviceUrls remain stable and return on the next start.
          await this.traefik.removeEnvRoutes(envId);
          await tx.env.update({
            where: { id: envId },
            data: {
              fargateTaskArn: null,
              fargatePublicIp: null,
              fargateBridgeCert: null,
              ...(!opts.silent
                ? { containerStatus: ContainerStatus.Stopped, lastContainerAt: new Date(), containerError: null }
                : {}),
            },
          });
          return true;
        },
        { timeout: opts.purgeVolumes ? 60_000 : 15_000 }
      );
      if (cleaned && !opts.silent) {
        log(`[fargate] stopped\n`);
      }
      if (!cleaned && opts.silent) throw new LaunchCancelled("Rebuild stop was superseded by a newer lifecycle action");
    } catch (err) {
      // Error reporting must obey the same identity/generation guard: a late
      // failure of an old stop cannot flip a replacement task to error.
      await this.withCurrentLaunchGuard(
        envId,
        {
          stillCurrent: (current) =>
            originalTaskArn !== undefined &&
            current.fargateTaskArn === originalTaskArn &&
            current.containerStatus === originalStatus,
          expectedGeneration: originalGeneration,
        },
        async (tx) => {
          const message = `stop failed: ${this.errMsg(err)}`;
          this.logger.error(`[fargate] env ${envId}: ${message}`);
          log(`[fargate] ERROR: ${message}\n`);
          await tx.env.update({
            where: { id: envId },
            data: { containerStatus: ContainerStatus.Error, lastContainerAt: new Date(), containerError: message },
          });
        }
      );
      if (opts.waitForTermination) throw err;
    }
  }

  // ---------- observation ----------------------------------------------------

  async listEnvContainers(envId: string): Promise<EnvContainersResult> {
    try {
      const env = await this.prisma.client.env.findUnique({
        where: { id: envId },
        select: { workspaceId: true, fargateTaskArn: true },
      });
      if (!env?.fargateTaskArn) return { containers: [], serviceReady: false };
      const conn = await this.connections.forEnvironment(envId);
      const task = await this.describeTask(conn, env.fargateTaskArn);
      if (!task) return { containers: [], serviceReady: false };
      const containers = (task.containers ?? []).map((c) => ({
        id: c.runtimeId ?? c.containerArn ?? "",
        name: c.name ?? "",
        service: c.name ?? "",
        status: `${c.lastStatus ?? "UNKNOWN"}${
          c.healthStatus && c.healthStatus !== "UNKNOWN" ? ` (${c.healthStatus.toLowerCase()})` : ""
        }`,
        image: c.image ?? "",
        health: this.mapHealth(c.healthStatus),
      }));
      const serviceReady =
        containers.length > 0 && task.lastStatus === "RUNNING" && !containers.some((c) => c.health === "starting");
      return { containers, serviceReady };
    } catch (err) {
      // Degrade to "no containers" for the UI, but never silently: a resolver
      // or AWS outage must be visible in the logs, not read as a stopped env.
      this.logger.warn(
        `listEnvContainers(${envId}) failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      return { containers: [], serviceReady: false };
    }
  }

  async getServiceLogs(envId: string, service: string, tail: number): Promise<ServiceLogsResult> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, fargateTaskArn: true },
    });
    if (!env) {
      return { ok: false, error: "Environment not found", knownServices: [] };
    }
    try {
      const conn = await this.connections.forEnvironment(envId);
      const { logs } = this.clients(conn);
      if (conn.destination === "managed" && !env.fargateTaskArn)
        return { ok: false, error: "No current managed task logs are available", knownServices: [] };
      // awslogs stream: <prefix>/<container>/<taskId>. Find this service's
      // streams (newest first) — covers the current task and recent ones.
      const streams = await logs.send(
        new DescribeLogStreamsCommand({
          logGroupName: conn.logGroupName!,
          logStreamNamePrefix: `env/${service}/`,
          orderBy: "LogStreamName",
          descending: true,
          limit: 5,
        })
      );
      const candidates = streams.logStreams ?? [];
      if (candidates.length === 0) {
        const { containers } = await this.listEnvContainers(envId);
        return {
          ok: false,
          error: `No logs found for service "${service}"`,
          knownServices: containers.map((c) => c.service),
        };
      }
      // Prefer the stream of the CURRENT task when we know it.
      const taskId = env.fargateTaskArn?.split("/").pop();
      const stream =
        candidates.find((s) => taskId && s.logStreamName?.endsWith(taskId)) ??
        (conn.destination === "managed"
          ? undefined
          : candidates.slice().sort((a, b) => (b.lastEventTimestamp ?? 0) - (a.lastEventTimestamp ?? 0))[0]);
      if (!stream) return { ok: false, error: "No logs found for this managed task", knownServices: [] };
      const events = await logs.send(
        new GetLogEventsCommand({
          logGroupName: conn.logGroupName!,
          logStreamName: stream.logStreamName!,
          limit: Math.min(tail, 5000),
          startFromHead: false,
        })
      );
      const text = (events.events ?? []).map((e) => e.message ?? "").join("\n");
      return {
        ok: true,
        text,
        service,
        containerIds: [stream.logStreamName ?? ""],
      };
    } catch (err) {
      return {
        ok: false,
        error: `Could not read CloudWatch logs: ${this.errMsg(err)}`,
        knownServices: [],
      };
    }
  }

  async streamRuntimeLogs(
    envId: string,
    onChunk: (text: string) => void
  ): Promise<LogStreamHandle | { error: string }> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, fargateTaskArn: true },
    });
    if (!env) return { error: "Environment not found" };
    let conn: FargateResolvedConnection;
    try {
      conn = await this.connections.forEnvironment(envId);
    } catch (err) {
      return { error: this.errMsg(err) };
    }
    const { logs } = this.clients(conn);
    const taskId = env.fargateTaskArn?.split("/").pop();
    if (conn.destination === "managed" && !taskId) return { error: "No running managed task for log streaming" };
    // Poll FilterLogEvents across the whole group (stream prefix "env")
    // scoped to this task's streams, advancing a time cursor. CloudWatch has
    // no push tail; 3s polling is indistinguishable from `logs -f` in the UI.
    let since = Date.now() - 60_000;
    let closed = false;
    const tick = async () => {
      if (closed) return;
      try {
        const res = await logs.send(
          new FilterLogEventsCommand({
            logGroupName: conn.logGroupName!,
            startTime: since,
            ...(taskId ? { logStreamNames: await this.taskStreams(conn, taskId) } : {}),
          })
        );
        const events = res.events ?? [];
        if (events.length > 0) {
          since = Math.max(...events.map((e) => e.timestamp ?? since)) + 1;
          const text = events
            .map((e) => {
              const svc = e.logStreamName?.split("/")[1] ?? "?";
              return `${svc}  | ${e.message ?? ""}`;
            })
            .join("\n");
          onChunk(text + "\n");
        }
      } catch (err) {
        onChunk(`[fargate] log poll error: ${this.errMsg(err)}\n`);
      }
      if (!closed) timer = setTimeout(() => void tick(), 3_000);
    };
    let timer = setTimeout(() => void tick(), 0);
    return {
      close() {
        closed = true;
        clearTimeout(timer);
      },
    };
  }

  // ---------- interaction ----------------------------------------------------

  /**
   * Interactive shell via ECS ExecuteCommand: the session is brokered
   * through AWS's public SSM endpoints — no network path into the client VPC
   * is needed. The `session-manager-plugin` binary speaks the SSM session
   * protocol; we run it in a PTY (exactly how the AWS CLI does) and adapt it
   * to the ShellSession shape the terminal WebSocket expects.
   */
  async openShell(
    envId: string,
    containerKey: string,
    size: { cols: number; rows: number }
  ): Promise<ShellSession | null> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, fargateTaskArn: true },
    });
    if (!env?.fargateTaskArn) return null;
    const conn = await this.connections.forEnvironment(envId);
    const task = await this.describeTask(conn, env.fargateTaskArn);
    if (!task || task.lastStatus !== "RUNNING") return null;
    const container = (task.containers ?? []).find(
      (c) => c.name === containerKey || c.runtimeId === containerKey || (c.runtimeId ?? "").startsWith(containerKey)
    );
    if (!container?.name || container.lastStatus !== "RUNNING") return null;

    const { ecs } = this.clients(conn);
    const res = await ecs.send(
      new ExecuteCommandCommand({
        cluster: conn.clusterArn!,
        task: env.fargateTaskArn,
        container: container.name,
        interactive: true,
        command: "/bin/sh -c 'command -v bash >/dev/null && exec bash -l || exec sh -l'",
      })
    );
    const session = res.session;
    if (!session?.sessionId || !session.streamUrl || !session.tokenValue) {
      this.logger.error("[fargate] ExecuteCommand returned no session");
      return null;
    }

    const taskId = env.fargateTaskArn.split("/").pop();
    const clusterName = conn.clusterArn!.split("/").pop();
    let shell: pty.IPty;
    try {
      // Same five-arg invocation the AWS CLI uses. The binary ships with the
      // api image; dev hosts can point SESSION_MANAGER_PLUGIN_BIN anywhere.
      shell = pty.spawn(
        process.env.SESSION_MANAGER_PLUGIN_BIN || "session-manager-plugin",
        [
          JSON.stringify({
            SessionId: session.sessionId,
            StreamUrl: session.streamUrl,
            TokenValue: session.tokenValue,
          }),
          conn.region!,
          "StartSession",
          "",
          JSON.stringify({
            Target: `ecs:${clusterName}_${taskId}_${container.runtimeId}`,
          }),
          `https://ssm.${conn.region}.amazonaws.com`,
        ],
        {
          name: "xterm-256color",
          cols: size.cols,
          rows: size.rows,
          cwd: process.cwd(),
          env: process.env as { [key: string]: string },
        }
      );
    } catch (err) {
      this.logger.error(
        `[fargate] session-manager-plugin unavailable — install it on the api host ` +
          `(brew install --cask session-manager-plugin / see api Dockerfile): ${this.errMsg(err)}`
      );
      return null;
    }

    return {
      onData: (cb) => shell.onData(cb),
      onExit: (cb) => shell.onExit(cb),
      write: (data) => shell.write(data),
      resize: (cols, rows) => shell.resize(cols, rows),
      kill: () => shell.kill(),
    };
  }

  // ---------- helpers --------------------------------------------------------

  private clients(conn: FargateResolvedConnection) {
    return this.aws.clientsFor({
      roleArn: conn.roleArn!,
      externalId: conn.externalId,
      region: conn.region!,
    });
  }

  private startedBy(envId: string): string {
    // startedBy is capped at 36 chars; cuids fit with the prefix trimmed.
    return `wv-${envId}`.slice(0, 36);
  }

  private async describeTask(conn: FargateResolvedConnection, taskArn: string): Promise<Task | null> {
    const { ecs } = this.clients(conn);
    const res = await ecs.send(
      new DescribeTasksCommand({
        cluster: conn.clusterArn!,
        tasks: [taskArn],
        ...(this.runtime.enabled ? { include: ["TAGS" as const] } : {}),
      })
    );
    const task = res.tasks?.[0] ?? null;
    if (task) await this.observeTask(conn, task);
    return task;
  }

  private async assertDestination(envId: string): Promise<void> {
    const env = await this.prisma.client.env.findUniqueOrThrow({
      where: { id: envId },
      select: { fargateDestination: true },
    });
    if (env.fargateDestination === "byoc") return;
    if (env.fargateDestination !== "managed" || !this.managedAdmission || !this.lifecycle.enabled)
      throw new BadRequestException(
        "Managed compute is unavailable; Cloud admission and reliable lifecycle are required"
      );
  }

  private async admitManaged(envId: string, operation: "start" | "rebuild"): Promise<ManagedFargateGrant | undefined> {
    const env = await this.prisma.client.env.findUniqueOrThrow({
      where: { id: envId },
      select: { fargateDestination: true },
    });
    if (env.fargateDestination === "byoc") return undefined;
    if (!this.managedAdmission || !this.lifecycle.enabled)
      throw new BadRequestException("Managed admission unavailable");
    return this.managedAdmission.admit({ envId, operation });
  }

  private async preflightManaged(envId: string, operation: "start" | "rebuild") {
    const env = await this.prisma.client.env.findUniqueOrThrow({
      where: { id: envId },
      select: { fargateDestination: true },
    });
    if (env.fargateDestination === "byoc") return;
    if (!this.managedAdmission || !this.lifecycle.enabled)
      throw new BadRequestException("Managed admission unavailable");
    await this.managedAdmission.preflight({ envId, operation });
  }

  private async assertNoActiveLaunch(envId: string): Promise<void> {
    if (this.lifecycle.enabled && (await this.lifecycle.journal.hasActiveLaunch(envId))) {
      throw new BadRequestException(
        "A launch is still active or unresolved. Stop and wait for confirmed AWS termination before starting or rebuilding."
      );
    }
  }

  private async observeTask(conn: FargateResolvedConnection, task: Task): Promise<void> {
    if (!this.runtime.enabled || !task.startedBy?.startsWith("wv-")) return;
    if (task.tags?.find((tag) => tag.key === DEPLOYMENT_TAG_KEY)?.value !== deploymentId()) return;
    if (!taskBelongsToConnection(task, conn)) throw new Error("Task destination or tenant identity mismatch");
    // Diagnostics cannot break the existing BYOC lifecycle. Managed admission
    // must require durable writes before enabling paid execution in the future.
    const identity = {
      envId: task.startedBy.slice(3),
      workspaceId: conn.workspaceId,
      deploymentId: deploymentId(),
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
    ).catch((err) => {
      if (conn.destination === "managed") throw err;
      this.logger.error(`[runtime] observation failed: ${this.errMsg(err)}`);
    });
  }

  /** The task ENI's public IP — what Traefik proxies to in Phase 2. */
  private async resolvePublicIp(conn: FargateResolvedConnection, task: Task): Promise<string | null> {
    const eniId = task.attachments
      ?.find((a) => a.type === "ElasticNetworkInterface")
      ?.details?.find((d) => d.name === "networkInterfaceId")?.value;
    if (!eniId) return null;
    try {
      const { ec2 } = this.clients(conn);
      const res = await ec2.send(new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: [eniId] }));
      return res.NetworkInterfaces?.[0]?.Association?.PublicIp ?? null;
    } catch (err) {
      this.logger.warn(`[fargate] public IP lookup failed: ${this.errMsg(err)}`);
      return null;
    }
  }

  private async taskStreams(conn: FargateResolvedConnection, taskId: string): Promise<string[]> {
    const { logs } = this.clients(conn);
    const res = await logs.send(
      new DescribeLogStreamsCommand({
        logGroupName: conn.logGroupName!,
        logStreamNamePrefix: "env/",
        limit: 50,
      })
    );
    const names = (res.logStreams ?? []).map((s) => s.logStreamName ?? "").filter((n) => n.endsWith(`/${taskId}`));
    // FilterLogEvents rejects an empty stream list — fall back to the prefix.
    return names.length > 0 ? names : [`env/`];
  }

  private mapHealth(h: string | undefined): "healthy" | "starting" | "unhealthy" | "none" {
    if (h === "HEALTHY") return "healthy";
    if (h === "UNHEALTHY") return "unhealthy";
    // ECS reports UNKNOWN both for "no healthcheck" and "still starting";
    // container-level nuance arrives with task lastStatus, so map to none.
    return "none";
  }

  private async setStatus(envId: string, status: string, extra: { error?: string | null } = {}): Promise<void> {
    await this.prisma.client.env.update({
      where: { id: envId },
      data: {
        containerStatus: status,
        lastContainerAt: new Date(),
        ...(extra.error !== undefined && { containerError: extra.error }),
      },
    });
  }

  private async fail(envId: string, message: string): Promise<void> {
    this.logger.error(`[fargate] env ${envId}: ${message}`);
    this.logBuffer.push(envId, `[fargate] ERROR: ${message}\n`);
    await this.setStatus(envId, ContainerStatus.Error, { error: message });
  }

  private errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  /**
   * Run `body` under the Env row lock (shared with beginStart), but only while
   * this caller's view of the env is still the current one. Rechecks the
   * caller-supplied identity predicate and, when reliable lifecycle is on, the
   * lifecycle generation — a stale stop/rebuild that lost the race to a newer
   * launch must not erase its pointers or flip the winner to error.
   *
   * Returns `body`'s result, or `undefined` when the launch was superseded.
   */
  private async withCurrentLaunchGuard<T>(
    envId: string,
    guard: { stillCurrent: (current: EnvModel) => boolean; expectedGeneration: number | undefined },
    body: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeout?: number }
  ): Promise<T | undefined> {
    return this.prisma.client.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Env" WHERE "id" = ${envId} FOR UPDATE`;
      const current = await tx.env.findUnique({ where: { id: envId } });
      if (!current || !guard.stillCurrent(current)) return undefined;
      if (
        this.lifecycle.enabled &&
        (await tx.computeEnvLifecycle.findUnique({ where: { envId } }))?.generation !== guard.expectedGeneration
      )
        return undefined;
      return body(tx);
    }, options);
  }
}
