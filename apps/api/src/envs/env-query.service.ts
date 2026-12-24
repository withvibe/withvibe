import { Injectable, NotFoundException } from "@nestjs/common";
import { ContainerStatus } from "../compute/container-status";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { EnvSpecService } from "../env-spec/env-spec.service";
import { SERVICE_PRESETS } from "../env-spec/service-presets";
import { EnvComputeService } from "../compute/env-compute.service";
import { ClaudeRunnerService } from "../runner/claude-runner.service";
import { type EnvAssetMeta } from "./env-asset-limits";

/** Read side of envs: list + detail projections. No mutations live here. */
@Injectable()
export class EnvQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly envSpec: EnvSpecService,
    private readonly compute: EnvComputeService,
    private readonly runner: ClaudeRunnerService
  ) {}

  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const envs = await this.prisma.client.env.findMany({
      where: { workspaceId, deletedAt: null },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        envRepos: { include: { repo: { select: { id: true, name: true } } } },
        _count: { select: { messages: true } },
      },
      orderBy: { createdAt: "desc" },
    });
    return envs.map((e) => ({
      id: e.id,
      title: e.title,
      description: e.description,
      status: e.status,
      containerStatus: e.containerStatus,
      containerPorts: e.containerPorts,
      serviceUrls: e.serviceUrls,
      lastContainerAt: e.lastContainerAt,
      createdAt: e.createdAt,
      createdBy: e.createdBy,
      repos: e.envRepos.map((er) => er.repo),
      messageCount: e._count.messages,
      computeTarget: e.computeTarget,
      fargateDestination: e.computeTarget === "fargate" ? e.fargateDestination : null,
      managedSizeId: e.managedSizeId,
    }));
  }

  async detail(userId: string, workspaceId: string, envId: string) {
    const member = await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        envRepos: {
          include: {
            repo: {
              select: {
                id: true,
                name: true,
                url: true,
                clone: { select: { cloneStatus: true, branch: true } },
              },
            },
          },
        },
      },
    });

    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }

    // Runner status only matters when this env is on the claude_code engine.
    // Cheap docker CLI call — if claude_code isn't the selected engine, skip.
    const runnerStatus =
      env.chatEngine === "claude_code" ? await this.runner.uiStatus(envId).catch(() => "stopped" as const) : null;

    // Service readiness: the container can be "running" while the service
    // inside is still booting (e.g. a dev server doing npm install + first
    // compile). Derived from container healthchecks — false while any is still
    // "health: starting". Only probed when running (one cheap `docker ps`), and
    // defaults to true on error / for envs with no healthcheck so the preview
    // is never blocked. Lets the UI show "Service starting…".
    const serviceReady =
      env.containerStatus === ContainerStatus.Running
        ? await this.compute
            .driverFor(envId)
            .then((d) => d.listEnvContainers(envId))
            .then((r) => r.serviceReady)
            .catch(() => true)
        : false;

    return {
      id: env.id,
      title: env.title,
      description: env.description,
      status: env.status,
      containerStatus: env.containerStatus,
      serviceReady,
      containerPorts: env.containerPorts,
      serviceUrls: env.serviceUrls,
      containerError: env.containerError,
      lastContainerAt: env.lastContainerAt,
      composeFile: env.composeFile,
      // Present only for spec-authored envs. The UI edits this and lets the
      // compose file be read-only; a null spec means the compose was written
      // by hand and is the source of truth.
      serviceSpec: env.serviceSpec ?? null,
      // Credentials the compiler invented. This is the only place a user can
      // discover the password of a database they never configured.
      specCredentials: this.readSpecCredentials(env.specSecrets, env.serviceSpec),
      assetFiles: this.readAssetMeta(env.assetFiles),
      detectedDatabases: env.detectedDatabases,
      dbViewerPort: env.dbViewerPort,
      dbViewerStatus: env.dbViewerStatus,
      dbViewerError: env.dbViewerError,
      chatEngine: env.chatEngine,
      qaBrowserMode: env.qaBrowserMode,
      computeTarget: env.computeTarget,
      fargateDestination: env.computeTarget === "fargate" ? env.fargateDestination : null,
      managedSizeId: env.managedSizeId,
      modelChoice: env.modelChoice,
      sandboxBypass: env.sandboxBypass,
      runnerStatus,
      createdAt: env.createdAt,
      createdBy: env.createdBy,
      repos: env.envRepos.map((er) => ({
        envRepoId: er.id,
        id: er.repo.id,
        name: er.repo.name,
        url: er.repo.url,
        cloneStatus: er.repo.clone?.cloneStatus || "pending",
        cloneBranch: er.repo.clone?.branch,
        baseBranch: er.baseBranch,
        envBranch: er.branch,
        envCloneStatus: er.envCloneStatus,
        envCloneError: er.envCloneError,
      })),
      canDelete: member.role === "admin" || env.createdById === userId,
    };
  }

  /**
   * Credentials to show for a spec-authored env, recomposed from the stored
   * secrets plus the spec's own choices (user/database names are authored,
   * passwords are generated). Returns null for a hand-written compose env,
   * which has no generated credentials to report.
   */
  private readSpecCredentials(secrets: unknown, specValue: unknown): Record<string, Record<string, string>> | null {
    const stored = this.envSpec.asSecrets(secrets);
    if (!stored || !specValue) return null;
    let spec;
    try {
      spec = this.envSpec.asSpec(specValue);
    } catch {
      // A spec that no longer parses (hand-edited in the DB, or written by an
      // older version) must not break the env detail page.
      return null;
    }
    if (!spec) return null;
    const out: Record<string, Record<string, string>> = {};
    for (const [service, purposes] of Object.entries(stored)) {
      const svc = spec.services[service];
      if (!svc?.type) continue;
      const preset = SERVICE_PRESETS[svc.type];
      if (!preset.hasCredentials) continue;
      out[service] = {
        user: svc.user ?? preset.defaultUser ?? "app",
        database: svc.database ?? preset.defaultDatabase ?? "app",
        password: purposes.password ?? "",
      };
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  private readAssetMeta(raw: unknown): EnvAssetMeta[] {
    if (!Array.isArray(raw)) return [];
    const out: EnvAssetMeta[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const {
        path: p,
        size,
        updatedAt,
      } = item as {
        path?: unknown;
        size?: unknown;
        updatedAt?: unknown;
      };
      if (typeof p === "string" && typeof size === "number" && typeof updatedAt === "string") {
        out.push({ path: p, size, updatedAt });
      }
    }
    return out;
  }
}
