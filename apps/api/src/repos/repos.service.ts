import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { execFile } from "child_process";
import { promisify } from "util";
import { access, mkdir, rm } from "fs/promises";
import path from "path";
import { PrismaService } from "../prisma/prisma.service";
import { resolveRepoBaseDir } from "../common/repo-base-dir";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { credentialArgs, credentialEnv, redactCredentials, stripPersistedCredentials } from "../git/git-credentials";
import type { UpdateRepoDto } from "./dto/repo.dto";

const exec = promisify(execFile);

const GITHUB_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

@Injectable()
export class ReposService {
  private readonly repoLocks = new Map<string, Promise<void>>();

  constructor(
    @InjectPinoLogger(ReposService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  private get baseDir(): string {
    return resolveRepoBaseDir();
  }

  private parseGithubUrl(url: string): { owner: string; name: string; canonicalUrl: string } | null {
    const match = url.trim().match(GITHUB_URL_RE);
    if (!match) return null;
    const [, owner, name] = match;
    return {
      owner,
      name,
      canonicalUrl: `https://github.com/${owner}/${name}.git`,
    };
  }

  /**
   * The token to authenticate git with, never the URL to put it in.
   *
   * This used to return `https://x-access-token:<token>@github.com/...`, which
   * git then stored verbatim as `remote.origin.url`. That put the workspace PAT
   * in plaintext in every clone's `.git/config`, and pinned the clone to one
   * specific token: rotating it broke every later fetch / ls-remote / push with
   * "Invalid username or token" against a remote that reads as correct.
   * See git-credentials.ts.
   */
  private async gitTokenFor(workspaceId: string): Promise<string | null> {
    return (await this.tokenForWorkspace(workspaceId)) || process.env.GITHUB_TOKEN || null;
  }

  private async tokenForWorkspace(workspaceId: string): Promise<string | null> {
    const ws = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: { githubToken: true },
    });
    return ws?.githubToken ?? null;
  }

  private localPathFor(workspaceId: string, repoName: string): string {
    return path.join(this.baseDir, workspaceId, repoName);
  }

  /** Serialize operations on a single repo (clone, delete, fetch) to avoid races. */
  private async withRepoLock<T>(repoId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.repoLocks.get(repoId);
    if (existing) await existing.catch(() => {});
    let release!: () => void;
    const lock = new Promise<void>((r) => {
      release = r;
    });
    this.repoLocks.set(repoId, lock);
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(repoId) === lock) this.repoLocks.delete(repoId);
    }
  }

  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const repos = await this.prisma.client.repo.findMany({
      where: { workspaceId },
      include: { clone: true },
      orderBy: { createdAt: "asc" },
    });
    return repos.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      defaultForNewEnvs: r.defaultForNewEnvs,
      cloneStatus: r.clone?.cloneStatus || "pending",
      branch: r.clone?.branch,
      errorMsg: r.clone?.errorMsg,
      lastPulledAt: r.clone?.lastPulledAt,
      createdAt: r.createdAt,
    }));
  }

  async add(userId: string, workspaceId: string, url: string, branch: string | null = null) {
    await this.access.admin(userId, workspaceId);
    const parsed = this.parseGithubUrl(url);
    if (!parsed) {
      throw new BadRequestException("Invalid URL — must be https://github.com/owner/repo");
    }

    const existing = await this.prisma.client.repo.findUnique({
      where: { workspaceId_name: { workspaceId, name: parsed.name } },
    });
    if (existing) {
      throw new ConflictException(`A repo named "${parsed.name}" already exists`);
    }

    const localPath = this.localPathFor(workspaceId, parsed.name);

    const repo = await this.prisma.client.repo.create({
      data: {
        workspaceId,
        name: parsed.name,
        url: parsed.canonicalUrl,
        clone: {
          // `branch` doubles as the requested-branch record. We store the
          // explicit branch when given, else "" (sentinel for "let git pick
          // the remote default"). On a successful clone it's overwritten with
          // the actually-checked-out branch; on failure it's left as-is so
          // retry re-attempts the same branch (and "" stays a no-op).
          create: {
            localPath,
            cloneStatus: "pending",
            branch: branch ?? "",
          },
        },
      },
    });

    // Background clone — deferred so the 201 returns immediately.
    setImmediate(() => {
      void this.cloneInBackground(repo.id, workspaceId, parsed.canonicalUrl, localPath, branch).catch((err) => {
        this.logger.error(`cloneInBackground failed for repo ${repo.id}: ${err}`);
      });
    });

    return { id: repo.id };
  }

  private async cloneInBackground(
    repoId: string,
    workspaceId: string,
    canonicalUrl: string,
    localPath: string,
    branch: string | null = null
  ): Promise<void> {
    await this.withRepoLock(repoId, async () => {
      await this.prisma.client.repoClone.update({
        where: { repoId },
        data: { cloneStatus: "cloning", errorMsg: null },
      });

      try {
        const token = await this.gitTokenFor(workspaceId);
        await mkdir(path.dirname(localPath), { recursive: true });
        try {
          await access(localPath);
          await rm(localPath, { recursive: true, force: true });
        } catch {}

        // Canonical URL + credential helper: the clone's `origin` stays clean,
        // so the token is neither written to disk nor baked into the remote.
        await exec(
          "git",
          [
            ...credentialArgs(),
            "clone",
            "--depth",
            "50",
            ...(branch ? ["--branch", branch] : []),
            canonicalUrl,
            localPath,
          ],
          {
            env: credentialEnv(token),
            timeout: 5 * 60 * 1000,
          }
        );

        const { stdout: branchOut } = await exec("git", ["-C", localPath, "rev-parse", "--abbrev-ref", "HEAD"], {
          timeout: 10_000,
        });
        const detectedBranch = branchOut.trim() || branch || "main";

        await this.prisma.client.repoClone.update({
          where: { repoId },
          data: {
            cloneStatus: "ready",
            branch: detectedBranch,
            lastPulledAt: new Date(),
            errorMsg: null,
          },
        });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // The message goes to the DB and is rendered in the UI. The URL is
        // clean now, but a credential can still reach git's own error text.
        const redacted = redactCredentials(raw);
        await this.prisma.client.repoClone.update({
          where: { repoId },
          data: { cloneStatus: "error", errorMsg: redacted.slice(0, 500) },
        });
      }
    });
  }

  async retry(userId: string, workspaceId: string, repoId: string) {
    await this.access.admin(userId, workspaceId);
    const repo = await this.prisma.client.repo.findUnique({
      where: { id: repoId },
      include: { clone: true },
    });
    if (!repo || repo.workspaceId !== workspaceId) {
      throw new NotFoundException("Repo not found");
    }
    if (!repo.clone) {
      throw new NotFoundException("Repo clone record not found");
    }
    if (repo.clone.cloneStatus === "cloning") {
      throw new ConflictException("Clone already in progress");
    }

    await this.prisma.client.repoClone.update({
      where: { repoId },
      data: { cloneStatus: "pending", errorMsg: null },
    });

    const retryBranch = repo.clone.branch?.trim() || null;
    setImmediate(() => {
      void this.cloneInBackground(repo.id, workspaceId, repo.url, repo.clone!.localPath, retryBranch).catch((err) => {
        this.logger.error(`cloneInBackground (retry) failed for repo ${repo.id}: ${err}`);
      });
    });

    return { ok: true };
  }

  async update(userId: string, workspaceId: string, repoId: string, dto: UpdateRepoDto) {
    await this.access.admin(userId, workspaceId);
    const repo = await this.prisma.client.repo.findUnique({
      where: { id: repoId },
    });
    if (!repo || repo.workspaceId !== workspaceId) {
      throw new NotFoundException("Repo not found");
    }

    const data: { defaultForNewEnvs?: boolean } = {};
    if (dto.defaultForNewEnvs !== undefined) {
      data.defaultForNewEnvs = dto.defaultForNewEnvs;
    }
    const updated = await this.prisma.client.repo.update({
      where: { id: repoId },
      data,
    });
    return {
      id: updated.id,
      defaultForNewEnvs: updated.defaultForNewEnvs,
    };
  }

  async delete(userId: string, workspaceId: string, repoId: string) {
    await this.access.admin(userId, workspaceId);
    const repo = await this.prisma.client.repo.findUnique({
      where: { id: repoId },
    });
    if (!repo || repo.workspaceId !== workspaceId) {
      throw new NotFoundException("Repo not found");
    }
    const clone = await this.prisma.client.repoClone.findUnique({
      where: { repoId },
    });

    await this.prisma.client.$transaction([
      this.prisma.client.envRepo.deleteMany({ where: { repoId } }),
      this.prisma.client.repoClone.deleteMany({ where: { repoId } }),
      this.prisma.client.repo.delete({ where: { id: repoId } }),
    ]);

    if (clone?.localPath) {
      await rm(clone.localPath, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true };
  }

  /**
   * List branches on the repo's `origin`. Runs `git fetch origin --prune`
   * first so the result reflects current state. Used by the env creation UI
   * to populate the base-branch picker.
   */
  async listRemoteBranches(userId: string, workspaceId: string, repoId: string) {
    await this.access.member(userId, workspaceId);
    const repo = await this.prisma.client.repo.findUnique({
      where: { id: repoId },
      include: { clone: true },
    });
    if (!repo || repo.workspaceId !== workspaceId) {
      throw new NotFoundException("Repo not found");
    }
    if (!repo.clone || repo.clone.cloneStatus !== "ready") {
      return {
        branches: [] as string[],
        defaultBranch: null as string | null,
        cloneStatus: repo.clone?.cloneStatus ?? "pending",
      };
    }

    // Heal clones made before credentials moved out of the remote URL. Those
    // carry a specific token in `origin`, so once it is rotated every git op
    // here fails with "Invalid username or token" — against a remote that
    // looks right. Cheap and idempotent: one `git config --list` when clean.
    await stripPersistedCredentials(repo.clone.localPath, (key) =>
      this.logger.warn(`Removed persisted git credential from main clone ${repo.clone!.localPath}: ${key}`)
    ).catch(() => []);

    const token = await this.gitTokenFor(workspaceId);

    try {
      // List branches straight from the remote. `ls-remote` only transfers
      // the ref advertisement (no objects) and ignores the clone's shallow
      // single-branch fetch refspec, so it surfaces every branch and is
      // faster than fetch + for-each-ref. Auth comes from the credential
      // helper — `origin` is the canonical URL and carries no secret.
      const { stdout } = await exec(
        "git",
        [...credentialArgs(), "-C", repo.clone.localPath, "ls-remote", "--heads", "origin"],
        {
          timeout: 30_000,
          env: credentialEnv(token),
        }
      );
      const branches = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.includes("refs/heads/"))
        .map((l) => l.replace(/^[0-9a-f]+\s+refs\/heads\//, ""));
      return {
        branches,
        defaultBranch: repo.clone.branch,
        cloneStatus: "ready" as const,
      };
    } catch (err) {
      // An empty list here means "ls-remote failed" (bad token, network),
      // not "the repo has no branches" — log it and tell the client, so the
      // UI can distinguish a broken connection from an empty repo.
      this.logger.warn(
        `listRemoteBranches(${repoId}) failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      return {
        branches: [] as string[],
        defaultBranch: repo.clone.branch,
        cloneStatus: "ready" as const,
        error: "Could not list remote branches — check the GitHub token and network",
      };
    }
  }
}
