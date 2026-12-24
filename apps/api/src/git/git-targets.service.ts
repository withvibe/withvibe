import { Injectable, NotFoundException } from "@nestjs/common";
import { ContainerStatus } from "../compute/container-status";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { EnvComputeService } from "../compute/env-compute.service";
import { GitProxyService } from "../git-proxy/git-proxy.service";
import { HostGitTarget, SandboxGitTarget, sandboxRepoPath, type GitRepoTarget } from "./git-exec";

/**
 * Shared collaborator for the git services: resolves where a repository's git
 * commands run, validates env/repo access, and executes git through the
 * resolved target. Both GitStatusService and GitSyncService depend on it, so
 * it carries nothing specific to either flow.
 */
@Injectable()
export class GitTargetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly compute: EnvComputeService,
    private readonly gitProxy: GitProxyService
  ) {}

  /**
   * Resolve where this repository's git commands should run, or null when it
   * is not reachable at all.
   *
   * For a local env that means the host clone being ready. For a Fargate env
   * it means the task being up: the clone lives inside it, so a stopped
   * sandbox has no repository to talk to — which is the honest answer, not an
   * error, and is why every caller treats null as "not ready yet" rather than
   * as a failure.
   */
  async targetFor(
    er: {
      envId: string;
      envClonePath: string | null;
      envCloneStatus: string;
      repo: { name: string };
    },
    userId: string
  ): Promise<GitRepoTarget | null> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: er.envId },
      select: { containerStatus: true },
    });
    const sandbox = await this.compute.sandboxExecFor(er.envId);
    if (sandbox) {
      if (env?.containerStatus !== ContainerStatus.Running) return null;
      return new SandboxGitTarget(
        sandboxRepoPath(er.repo.name),
        (job) => sandbox.execStream(er.envId, job),
        // Scoped to the person who asked, so a push from the git panel is
        // attributed to them rather than to whoever started the env.
        this.gitProxy.gitConfigEnvFor(er.envId, userId)
      );
    }
    if (!er.envClonePath || er.envCloneStatus !== "ready") return null;
    return new HostGitTarget(er.envClonePath);
  }

  // ---- helpers --------------------------------------------------------

  async assertEnv(userId: string, workspaceId: string, envId: string) {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
  }

  async loadEnvRepo(envId: string, envRepoId: string) {
    const er = await this.prisma.client.envRepo.findUnique({
      where: { id: envRepoId },
      include: { repo: true, env: { select: { workspaceId: true } } },
    });
    if (!er || er.envId !== envId) {
      throw new NotFoundException("Repo not in this env");
    }
    return er;
  }

  /**
   * Why a repository has no target. The two causes are completely different
   * from where the user is standing — a clone that has not finished versus a
   * sandbox that is switched off — and "Env clone not ready" explained
   * neither.
   */
  async notReadyMessage(er: { envId: string }): Promise<string> {
    const sandbox = await this.compute.sandboxExecFor(er.envId);
    return sandbox
      ? "This environment isn't running, so its repositories aren't available. Start the environment and try again."
      : "This repository isn't ready yet — its clone hasn't finished.";
  }

  // Every git operation in this service goes through here, which is what makes
  // "the repo is on the host" and "the repo is inside a Fargate task" a
  // difference of one object rather than a difference of thirteen endpoints.
  async run(git: GitRepoTarget, args: string[], timeoutMs = 30_000): Promise<string> {
    return git.run(args, { timeoutMs });
  }

  // Treats fatal errors as soft failures so status can still report when
  // a repo isn't initialized/ready yet.
  async tryRun(git: GitRepoTarget, args: string[], timeoutMs = 30_000): Promise<string | null> {
    try {
      return await this.run(git, args, timeoutMs);
    } catch {
      return null;
    }
  }
}
