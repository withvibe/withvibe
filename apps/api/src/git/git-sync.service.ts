import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";
import { createAnthropicClient } from "../common/anthropic-client";
import type { CreatePullRequestDto, PullDto } from "./dto/git.dto";
import { PrismaService } from "../prisma/prisma.service";
import { committerIdentity } from "../git-proxy/github-credential";
import type { GitRepoTarget } from "./git-exec";
import { GitTargetsService } from "./git-targets.service";
import { GitStatusService } from "./git-status.service";
import { GithubApiClient, injectTokenIntoRemote, parseGithubUrl } from "./github-api.client";

type PullSuggestedAction = {
  id: "ask-devops" | "retry" | "discard-local" | "confirm-discard" | "cancel" | "open-settings";
  label: string;
  description: string;
};

type PullNeedsAttention = {
  kind: "dirty-blocked" | "diverged" | "merge-conflict" | "stash-pop-conflict" | "no-remote";
  message: string;
  conflictedFiles?: string[];
  suggestedActions: PullSuggestedAction[];
};

export type PullResult = {
  ok: boolean;
  envRepoId: string;
  name: string;
  branch: string | null;
  mode: "auto-stash" | "discard";
  pulledCommits: number;
  stashed: boolean;
  stashRestored: boolean;
  backupRef: string | null;
  notice?: string;
  needsAttention?: PullNeedsAttention;
  error?: string;
};

/** The EnvRepo row shape every sync flow works against. */
type PullEnvRepo = {
  id: string;
  envId: string;
  branch: string | null;
  baseBranch: string | null;
  envClonePath: string | null;
  envCloneStatus: string;
  repo: { name: string; url: string };
};

/**
 * Mutating git flows: commit, push, pull (with its backup/stash safety net),
 * recovery, PR/merge via the GitHub API client, and the AI commit-message
 * suggestion.
 */
@Injectable()
export class GitSyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: GitTargetsService,
    private readonly status: GitStatusService,
    private readonly github: GithubApiClient
  ) {}

  // Defense in depth: even though env clones always live on a dedicated
  // `env/<slug>-<id>` branch, refuse to push if the active branch happens
  // to match the protected base (main/master or whatever EnvRepo.baseBranch
  // is set to). Toggleable via `Workspace.protectBaseBranch`.
  private async assertNotProtectedBranch(workspaceId: string, branch: string, baseBranch: string | null) {
    const ws = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: { protectBaseBranch: true },
    });
    if (!ws?.protectBaseBranch) return;
    const protectedNames = new Set([baseBranch, "main", "master"].filter(Boolean) as string[]);
    if (protectedNames.has(branch)) {
      throw new BadRequestException(
        `Refusing to push: branch "${branch}" is protected. ` + `Disable Workspace.protectBaseBranch to override.`
      );
    }
  }

  // ---- commit ---------------------------------------------------------

  async commit(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string,
    message: string,
    paths?: string[]
  ) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    const git = await this.targets.targetFor(er, userId);
    if (!git) throw new BadRequestException(await this.targets.notReadyMessage(er));
    const trimmed = message.trim();
    if (!trimmed) throw new BadRequestException("Commit message required");

    const safePaths = paths && paths.length > 0 ? await this.validatePathsFromStatus(git, paths) : null;

    if (safePaths) {
      // Partial commit: stage only the requested paths (includes untracked
      // and tracked-but-deleted). `-A` scopes the stage to those paths.
      await this.targets.run(git, ["add", "-A", "--", ...safePaths]);
    } else {
      await this.targets.run(git, ["add", "-A"]);
    }

    const status = await this.targets.tryRun(git, ["status", "--porcelain"]);
    if (!status || !status.trim()) {
      throw new BadRequestException("Nothing to commit");
    }
    await this.ensureCommitterIdentity(git, userId);
    if (safePaths) {
      await this.targets.run(git, ["commit", "-m", trimmed, "--", ...safePaths]);
    } else {
      await this.targets.run(git, ["commit", "-m", trimmed]);
    }
    const sha = (await this.targets.run(git, ["rev-parse", "HEAD"])).trim();
    return { ok: true, sha };
  }

  // Only accept paths that match a real entry from `git status --porcelain`.
  // Prevents flag-injection ("-foo"), directory-escape ("../x"), or committing
  // paths the user shouldn't be able to touch via this endpoint.
  private async validatePathsFromStatus(git: GitRepoTarget, requested: string[]): Promise<string[]> {
    const porcelain = await this.targets.tryRun(git, ["status", "--porcelain=v1"]);
    const known = new Set<string>();
    if (porcelain) {
      for (const line of porcelain.split("\n")) {
        if (!line) continue;
        known.add(line.slice(3));
      }
    }
    const out: string[] = [];
    for (const raw of requested) {
      if (typeof raw !== "string") continue;
      const p = raw.trim();
      if (!p || p.startsWith("-")) continue;
      if (known.has(p)) out.push(p);
    }
    if (out.length === 0) {
      throw new BadRequestException("No valid paths selected");
    }
    return out;
  }

  async commitAll(userId: string, workspaceId: string, envId: string, message: string) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const ers = await this.prisma.client.envRepo.findMany({
      // Readiness is targetFor's call: a sandbox env has no host clone to
      // be "ready", and filtering on that here would silently skip every
      // repository in it.
      where: { envId },
      include: { repo: true },
    });
    const trimmed = message.trim();
    if (!trimmed) throw new BadRequestException("Commit message required");

    const results: { envRepoId: string; name: string; ok: boolean; sha?: string; error?: string }[] = [];
    for (const er of ers) {
      const git = await this.targets.targetFor(er, userId);
      if (!git) {
        results.push({
          envRepoId: er.id,
          name: er.repo.name,
          ok: false,
          error: await this.targets.notReadyMessage(er),
        });
        continue;
      }
      try {
        await this.targets.run(git, ["add", "-A"]);
        const status = await this.targets.tryRun(git, ["status", "--porcelain"]);
        if (!status || !status.trim()) {
          results.push({ envRepoId: er.id, name: er.repo.name, ok: true });
          continue;
        }
        await this.ensureCommitterIdentity(git, userId);
        await this.targets.run(git, ["commit", "-m", trimmed]);
        const sha = (await this.targets.run(git, ["rev-parse", "HEAD"])).trim();
        results.push({ envRepoId: er.id, name: er.repo.name, ok: true, sha });
      } catch (err) {
        results.push({
          envRepoId: er.id,
          name: er.repo.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { results };
  }

  private async ensureCommitterIdentity(git: GitRepoTarget, userId: string) {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        githubLogin: true,
        githubUserId: true,
      },
    });
    // A user who has connected their GitHub account commits under the address
    // GitHub attributes to it, so the commit shows up as theirs there and not
    // only in `git log`. Shared derivation with the sandbox clone, so a commit
    // the agent makes is attributed exactly like one made from the git panel.
    const { name, email } = committerIdentity(user ?? { id: userId, name: null, email: null });
    // Local-only git identity — never overrides system config outside this repo.
    await this.targets.tryRun(git, ["config", "user.name", name]);
    await this.targets.tryRun(git, ["config", "user.email", email]);
  }

  // ---- push -----------------------------------------------------------

  async push(userId: string, workspaceId: string, envId: string, envRepoId: string) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    const git = await this.targets.targetFor(er, userId);
    if (!git || !er.branch) {
      throw new BadRequestException(await this.targets.notReadyMessage(er));
    }
    await this.assertNotProtectedBranch(workspaceId, er.branch, er.baseBranch);

    // Who holds the credential is the one real difference between the two
    // targets. On the host we inject the workspace's GitHub token into the
    // remote URL for this one command. In a sandbox we must not: the token
    // would be handed to infrastructure we do not control, which is the exact
    // thing the git proxy exists to prevent. There, `origin` already points at
    // the proxy and the credential is the per-(env, user) token in the
    // command's environment — so the push is also attributed to the person who
    // clicked, rather than to whoever owns the shared token.
    let destination = "origin";
    let token: string | null = null;
    if (git.kind === "host") {
      token = await this.workspaceGithubToken(workspaceId);
      if (!token) {
        throw new BadRequestException("No GitHub token configured for this workspace");
      }
      const remoteUrl = await this.targets.run(git, ["config", "--get", "remote.origin.url"]);
      const authedUrl = injectTokenIntoRemote(remoteUrl.trim(), token);
      if (!authedUrl) throw new BadRequestException("Unsupported remote URL");
      destination = authedUrl;
    }

    try {
      await this.targets.run(git, ["push", "--set-upstream", destination, `HEAD:refs/heads/${er.branch}`], 120_000);
      // Wire up the named-remote tracking ref so later ahead/behind checks
      // resolve via `@{u}` instead of falling back to a heuristic.
      // `push --set-upstream <URL>` points tracking at the URL string rather
      // than at `origin`, so we stamp `refs/remotes/origin/<branch>` to the
      // SHA we just pushed (HEAD) and point the local branch's upstream at
      // that named ref. No network needed. Soft-fail — a successful push
      // shouldn't turn into an error if these cleanup steps hiccup.
      const headSha = (await this.targets.tryRun(git, ["rev-parse", "HEAD"]))?.trim();
      if (headSha) {
        await this.targets.tryRun(git, ["update-ref", `refs/remotes/origin/${er.branch}`, headSha]);
        await this.targets.tryRun(git, ["branch", "--set-upstream-to", `origin/${er.branch}`]);
      }
      return { ok: true, branch: er.branch };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Strip the token from any error message so it can't leak to the client.
      const safe = token ? msg.split(token).join("***") : msg;
      throw new BadRequestException(`Push failed: ${safe}`);
    }
  }

  async pushAll(userId: string, workspaceId: string, envId: string) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const ers = await this.prisma.client.envRepo.findMany({
      // Readiness is targetFor's call: a sandbox env has no host clone to
      // be "ready", and filtering on that here would silently skip every
      // repository in it.
      where: { envId },
      include: { repo: true },
    });
    const results: { envRepoId: string; name: string; ok: boolean; error?: string }[] = [];
    for (const er of ers) {
      try {
        await this.push(userId, workspaceId, envId, er.id);
        results.push({ envRepoId: er.id, name: er.repo.name, ok: true });
      } catch (err) {
        results.push({
          envRepoId: er.id,
          name: er.repo.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { results };
  }

  // ---- pull -----------------------------------------------------------

  // The flow is built for non-technical users: every pull creates a recoverable
  // backup ref before touching anything, dirty changes are auto-stashed and
  // popped back, and any failure path returns a structured `needsAttention`
  // object with plain-English suggestedActions instead of raw git errors.
  async pull(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string,
    options: PullDto = {}
  ): Promise<PullResult> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    return this.pullEnvRepo(userId, workspaceId, er, options);
  }

  async pullAll(
    userId: string,
    workspaceId: string,
    envId: string,
    options: PullDto = {}
  ): Promise<{ results: PullResult[] }> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const ers = await this.prisma.client.envRepo.findMany({
      // Readiness is targetFor's call: a sandbox env has no host clone to
      // be "ready", and filtering on that here would silently skip every
      // repository in it.
      where: { envId },
      include: { repo: true, env: { select: { workspaceId: true } } },
    });
    const results: PullResult[] = [];
    // Sequential — clearer per-repo progress for non-technical users, and
    // avoids hammering the GitHub API with parallel fetches.
    for (const er of ers) {
      results.push(await this.pullEnvRepo(userId, workspaceId, er, options));
    }
    return { results };
  }

  private async pullEnvRepo(
    userId: string,
    workspaceId: string,
    er: PullEnvRepo,
    options: { mode?: "auto-stash" | "discard"; confirmDiscard?: boolean }
  ): Promise<PullResult> {
    const mode = options.mode ?? "auto-stash";
    const base: PullResult = {
      ok: false,
      envRepoId: er.id,
      name: er.repo.name,
      branch: er.branch,
      mode,
      pulledCommits: 0,
      stashed: false,
      stashRestored: false,
      backupRef: null,
    };
    const git = await this.targets.targetFor(er, userId);
    if (!git || !er.branch) {
      return this.repositoryNotReady(base, er);
    }
    if (mode === "discard" && !options.confirmDiscard) {
      return this.discardConfirmationRequired(base);
    }

    const branch = er.branch;

    const credential = await this.resolvePullCredential(git, workspaceId, base);
    if ("failure" in credential) return credential.failure;
    const { source, token } = credential;

    const { headSha, stamp } = await this.recordPrePullBackup(git, base);

    const fetchFailure = await this.fetchRemoteBranch(git, source, token, branch, base);
    if (fetchFailure) return fetchFailure;

    const remoteRef = `refs/remotes/origin/${branch}`;

    // ---- DISCARD MODE: reset to remote, drop everything ----
    if (mode === "discard") {
      return this.pullByDiscard(git, remoteRef, headSha, base);
    }

    // ---- AUTO-STASH MODE ----
    return this.pullByAutoStash(git, { remoteRef, branch, headSha, stamp, token, userId, base });
  }

  private async repositoryNotReady(base: PullResult, er: { envId: string }): Promise<PullResult> {
    return {
      ...base,
      needsAttention: {
        kind: "no-remote",
        message: await this.targets.notReadyMessage(er),
        suggestedActions: [
          {
            id: "ask-devops",
            label: "Ask DevOps agent",
            description: "The DevOps agent can help finish setting up this repository.",
          },
        ],
      },
    };
  }

  private discardConfirmationRequired(base: PullResult): PullResult {
    return {
      ...base,
      needsAttention: {
        kind: "dirty-blocked",
        message: "Throwing away local changes is permanent and can't be undone. Confirm the discard to proceed.",
        suggestedActions: [
          {
            id: "confirm-discard",
            label: "Yes, discard my changes",
            description: "Reset this repository to match GitHub exactly. Your unsaved work will be lost.",
          },
          {
            id: "cancel",
            label: "Cancel",
            description: "Keep my local changes.",
          },
        ],
      },
    };
  }

  // Same split as push: on the host the workspace token goes into the URL
  // for this one fetch; in a sandbox it must never travel there, and
  // `origin` already points at the git proxy.
  private async resolvePullCredential(
    git: GitRepoTarget,
    workspaceId: string,
    base: PullResult
  ): Promise<{ source: string; token: string | null } | { failure: PullResult }> {
    let source = "origin";
    let token: string | null = null;
    if (git.kind === "host") {
      token = await this.workspaceGithubToken(workspaceId);
      if (!token) {
        return {
          failure: {
            ...base,
            needsAttention: {
              kind: "no-remote",
              message: "No GitHub token is configured for this workspace.",
              suggestedActions: [
                {
                  id: "open-settings",
                  label: "Open workspace settings",
                  description: "Add a GitHub token under Workspace → Settings.",
                },
              ],
            },
          },
        };
      }
      const remoteUrl = (await this.targets.tryRun(git, ["config", "--get", "remote.origin.url"]))?.trim();
      if (!remoteUrl) {
        return {
          failure: {
            ...base,
            needsAttention: {
              kind: "no-remote",
              message: "This repository doesn't have a GitHub remote configured.",
              suggestedActions: [
                {
                  id: "ask-devops",
                  label: "Ask DevOps agent",
                  description: "The DevOps agent can wire up the remote for you.",
                },
              ],
            },
          },
        };
      }
      const authedUrl = injectTokenIntoRemote(remoteUrl, token);
      if (!authedUrl) {
        return {
          failure: {
            ...base,
            needsAttention: {
              kind: "no-remote",
              message: "The repository's remote URL isn't a recognized GitHub URL.",
              suggestedActions: [
                {
                  id: "ask-devops",
                  label: "Ask DevOps agent",
                  description: "The DevOps agent can help fix the remote URL.",
                },
              ],
            },
          },
        };
      }
      source = authedUrl;
    }
    return { source, token };
  }

  // Backup ref BEFORE any mutation. Lives under refs/withvibe-backup/ so it
  // doesn't pollute tag listings and is easy to clean up later.
  private async recordPrePullBackup(
    git: GitRepoTarget,
    base: PullResult
  ): Promise<{ headSha: string | undefined; stamp: string }> {
    const headSha = (await this.targets.tryRun(git, ["rev-parse", "HEAD"]))?.trim();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupRef = headSha ? `refs/withvibe-backup/pre-pull/${stamp}` : null;
    if (headSha && backupRef) {
      await this.targets.tryRun(git, ["update-ref", backupRef, headSha]);
      base.backupRef = backupRef;
    }
    return { headSha, stamp };
  }

  // Fetch into FETCH_HEAD and stamp refs/remotes/origin/<branch> so later
  // status calls resolve ahead/behind correctly.
  private async fetchRemoteBranch(
    git: GitRepoTarget,
    source: string,
    token: string | null,
    branch: string,
    base: PullResult
  ): Promise<PullResult | null> {
    try {
      await this.targets.run(git, ["fetch", source, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 120_000);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safe = token ? msg.split(token).join("***") : msg;
      return {
        ...base,
        needsAttention: {
          kind: "no-remote",
          message: `Couldn't reach GitHub. ${safe.slice(0, 200)}`,
          suggestedActions: [
            {
              id: "retry",
              label: "Try again",
              description: "Retry the pull.",
            },
            {
              id: "ask-devops",
              label: "Ask DevOps agent",
              description: "Get help diagnosing the connection issue.",
            },
          ],
        },
      };
    }
  }

  private async pullByDiscard(
    git: GitRepoTarget,
    remoteRef: string,
    headSha: string | undefined,
    base: PullResult
  ): Promise<PullResult> {
    try {
      await this.targets.run(git, ["reset", "--hard", remoteRef]);
      await this.targets.tryRun(git, ["clean", "-fd"]);
      const newHead = (await this.targets.tryRun(git, ["rev-parse", "HEAD"]))?.trim();
      const pulled = await this.countCommitsBetween(git, headSha, newHead);
      return {
        ...base,
        ok: true,
        pulledCommits: pulled,
        notice:
          pulled > 0
            ? `Replaced your local copy with the latest from GitHub (${pulled} commit${pulled === 1 ? "" : "s"}). Local changes were discarded.`
            : "Replaced your local copy with the latest from GitHub. Local changes were discarded.",
      };
    } catch (err) {
      return {
        ...base,
        error: err instanceof Error ? err.message : String(err),
        needsAttention: {
          kind: "merge-conflict",
          message: "Couldn't reset this repository. The DevOps agent can take a look.",
          suggestedActions: [
            {
              id: "ask-devops",
              label: "Ask DevOps agent",
              description: "Get help recovering this repository.",
            },
          ],
        },
      };
    }
  }

  private async pullByAutoStash(
    git: GitRepoTarget,
    input: {
      remoteRef: string;
      branch: string;
      headSha: string | undefined;
      stamp: string;
      token: string | null;
      userId: string;
      base: PullResult;
    }
  ): Promise<PullResult> {
    const { remoteRef, branch, headSha, stamp, token, userId, base } = input;

    // Bail out cheap if there's nothing to pull.
    const { ahead, behind } = await this.aheadBehind(git, remoteRef);
    if (behind === 0) {
      return {
        ...base,
        ok: true,
        pulledCommits: 0,
        notice: "Already up to date with GitHub.",
      };
    }

    const stashed = await this.stashDirtyChanges(git, stamp, base);

    const mergeFailure = await this.mergeFetchedBranch(git, { remoteRef, branch, ahead, stashed, token, userId, base });
    if (mergeFailure) return mergeFailure;

    const { stashPopConflicted, conflictedFiles } = await this.restoreStash(git, stashed, base);

    const newHead = (await this.targets.tryRun(git, ["rev-parse", "HEAD"]))?.trim();
    const pulled = await this.countCommitsBetween(git, headSha, newHead);

    if (stashPopConflicted) {
      return {
        ...base,
        pulledCommits: pulled,
        ok: false,
        notice: `Pulled ${pulled} commit${pulled === 1 ? "" : "s"} from GitHub, but your unsaved changes need attention.`,
        needsAttention: {
          kind: "stash-pop-conflict",
          message:
            "GitHub's changes were pulled in successfully, but the unsaved changes you had touch some of the same lines. The DevOps agent can help you re-apply them.",
          conflictedFiles,
          suggestedActions: [
            {
              id: "ask-devops",
              label: "Ask DevOps agent",
              description: "Walk through merging your unsaved changes with the latest code.",
            },
          ],
        },
      };
    }

    const stashNote = base.stashed ? " We set your unsaved changes aside before pulling and put them back after." : "";
    return {
      ...base,
      ok: true,
      pulledCommits: pulled,
      notice: `Pulled ${pulled} commit${pulled === 1 ? "" : "s"} from GitHub.${stashNote}`,
    };
  }

  private async aheadBehind(git: GitRepoTarget, remoteRef: string): Promise<{ ahead: number; behind: number }> {
    const counts = await this.targets.tryRun(git, ["rev-list", "--left-right", "--count", `${remoteRef}...HEAD`]);
    let behind = 0;
    let ahead = 0;
    if (counts) {
      const [b, a] = counts
        .trim()
        .split(/\s+/)
        .map((n) => Number(n) || 0);
      behind = b;
      ahead = a;
    }
    return { ahead, behind };
  }

  // Stash dirty/untracked changes if any, before merging.
  private async stashDirtyChanges(git: GitRepoTarget, stamp: string, base: PullResult): Promise<boolean> {
    const dirty = (await this.targets.tryRun(git, ["status", "--porcelain=v1"]))?.trim();
    if (!dirty) return false;
    const stashMsg = `withvibe pre-pull ${stamp}`;
    const stashOut = await this.targets.tryRun(git, ["stash", "push", "-u", "-m", stashMsg]);
    // `git stash push` prints "No local changes to save" when there's nothing
    // worth stashing (e.g. only ignored files). Treat absence of "Saved" as
    // not-stashed so we don't try to pop nothing later.
    if (stashOut && /Saved working directory/i.test(stashOut)) {
      base.stashed = true;
      return true;
    }
    return false;
  }

  // Try fast-forward first; if we're diverged (ahead > 0), allow a merge
  // commit. Either way, on conflict we abort and surface needsAttention.
  private async mergeFetchedBranch(
    git: GitRepoTarget,
    input: {
      remoteRef: string;
      branch: string;
      ahead: number;
      stashed: boolean;
      token: string | null;
      userId: string;
      base: PullResult;
    }
  ): Promise<PullResult | null> {
    const { remoteRef, branch, ahead, stashed, token, userId, base } = input;
    try {
      if (ahead === 0) {
        await this.targets.run(git, ["merge", "--ff-only", remoteRef]);
      } else {
        await this.ensureCommitterIdentity(git, userId);
        await this.targets.run(git, ["merge", "--no-edit", "-m", `Merge origin/${branch} into ${branch}`, remoteRef]);
      }
      return null;
    } catch (err) {
      // Capture conflicted files BEFORE aborting — abort wipes them.
      let conflictedFiles: string[] = [];
      const unmerged = await this.targets.tryRun(git, ["diff", "--name-only", "--diff-filter=U"]);
      if (unmerged) {
        conflictedFiles = unmerged
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      await this.targets.tryRun(git, ["merge", "--abort"]);
      // Restore the user's stash so they're back to where they started.
      if (stashed) {
        const popped = await this.targets.tryRun(git, ["stash", "pop"]);
        base.stashRestored = popped !== null;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const safe = token ? errMsg.split(token).join("***") : errMsg;
      return {
        ...base,
        error: safe.slice(0, 300),
        needsAttention: {
          kind: "merge-conflict",
          message:
            "Your local work and the changes from GitHub touch some of the same lines. Nothing was changed — the DevOps agent can help you sort this out.",
          conflictedFiles,
          suggestedActions: [
            {
              id: "ask-devops",
              label: "Ask DevOps agent",
              description: "Let the DevOps agent walk you through resolving the conflict.",
            },
            {
              id: "discard-local",
              label: "Throw away my changes and pull",
              description: "Reset this repository to match GitHub exactly. Permanent.",
            },
            {
              id: "cancel",
              label: "Cancel",
              description: "Leave this repository as it was.",
            },
          ],
        },
      };
    }
  }

  // Pop the stash. If it conflicts, leave it alone — the user has the pulled
  // changes plus their stash to merge by hand (with DevOps agent help).
  private async restoreStash(
    git: GitRepoTarget,
    stashed: boolean,
    base: PullResult
  ): Promise<{ stashPopConflicted: boolean; conflictedFiles: string[] }> {
    let stashPopConflicted = false;
    let conflictedFiles: string[] = [];
    if (stashed) {
      try {
        await this.targets.run(git, ["stash", "pop"]);
        base.stashRestored = true;
      } catch {
        stashPopConflicted = true;
        const unmerged = await this.targets.tryRun(git, ["diff", "--name-only", "--diff-filter=U"]);
        if (unmerged) {
          conflictedFiles = unmerged
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
    }
    return { stashPopConflicted, conflictedFiles };
  }

  // Restore HEAD to a backup ref created by an earlier pull. Used as the
  // safety-net "undo" when a non-technical user wants to back out.
  async recoverFromBackup(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string,
    backupRef: string
  ): Promise<{ ok: boolean; restoredTo: string | null; message?: string }> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    const git = await this.targets.targetFor(er, userId);
    if (!git) throw new BadRequestException(await this.targets.notReadyMessage(er));
    // Only allow refs we created — block arbitrary input.
    if (!/^refs\/withvibe-backup\/pre-pull\/[A-Za-z0-9._-]+$/.test(backupRef)) {
      throw new BadRequestException("Invalid backup reference");
    }
    const sha = (await this.targets.tryRun(git, ["rev-parse", "--verify", backupRef]))?.trim();
    if (!sha) {
      return {
        ok: false,
        restoredTo: null,
        message: "Backup point no longer exists.",
      };
    }
    try {
      await this.targets.run(git, ["reset", "--hard", sha]);
      return { ok: true, restoredTo: sha };
    } catch (err) {
      throw new BadRequestException(`Recover failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async countCommitsBetween(
    git: GitRepoTarget,
    from: string | null | undefined,
    to: string | null | undefined
  ): Promise<number> {
    if (!from || !to || from === to) return 0;
    const out = await this.targets.tryRun(git, ["rev-list", "--count", `${from}..${to}`]);
    return out ? Number(out.trim()) || 0 : 0;
  }

  private async workspaceGithubToken(workspaceId: string): Promise<string | null> {
    const ws = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: { githubToken: true },
    });
    return ws?.githubToken || process.env.GITHUB_TOKEN || null;
  }

  // ---- create PR ------------------------------------------------------

  /**
   * Refuse to open a PR for a branch that carries nothing, and say which of the
   * two reasons it is — they need opposite actions:
   *
   *   - uncommitted work  → commit it (the edits exist, just not in git)
   *   - nothing at all    → there is genuinely no change to propose
   *
   * Unpushed commits are NOT an error: pushing is part of opening the PR.
   */
  /**
   * How many commits the pushed branch has that its base doesn't — GitHub's
   * own criterion for whether a PR can be opened.
   *
   * Returns null when there's nothing meaningful to compare (the branch was
   * never pushed, or the base ref isn't present locally), in which case the
   * caller should defer rather than guess.
   */
  private async remoteCommitCount(
    userId: string,
    envId: string,
    envRepoId: string,
    branch: string,
    baseBranch: string | null
  ): Promise<number | null> {
    if (!baseBranch) return null;
    const er = await this.targets.loadEnvRepo(envId, envRepoId).catch(() => null);
    if (!er) return null;
    const git = await this.targets.targetFor(er, userId);
    if (!git) return null;
    const head = `origin/${branch}`;
    const base = `origin/${baseBranch}`;
    for (const ref of [head, base]) {
      const ok = await this.targets.tryRun(git, ["rev-parse", "--verify", "--quiet", ref]);
      if (!ok || !ok.trim()) return null;
    }
    const out = await this.targets.tryRun(git, ["rev-list", "--count", `${base}..${head}`]);
    if (out == null) return null;
    const n = Number(out.trim());
    return Number.isFinite(n) ? n : null;
  }

  private async assertBranchHasSomethingToMerge(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string,
    branch: string
  ): Promise<void> {
    const status = await this.status.repoStatus(userId, workspaceId, envId, envRepoId).catch(() => null);
    if (!status) return; // can't tell — let GitHub have the final word

    const changed = status.staged + status.unstaged + status.untracked;

    // `status.ahead` counts commits that exist LOCALLY but not on the remote
    // branch — which is the opposite of what makes a PR possible. GitHub can
    // only see what has been pushed, so treating ahead > 0 as "we have commits
    // to propose" passed the check and then failed at GitHub with the same
    // unhelpful 422 this pre-flight exists to prevent.
    //
    // The question GitHub actually asks is whether the REMOTE branch has
    // commits the base doesn't. Ask that one.
    const remoteCommits = await this.remoteCommitCount(userId, envId, envRepoId, branch, status.baseBranch);
    if (remoteCommits === null) return; // no remote ref to compare — let GitHub decide
    if (remoteCommits > 0) return; // genuinely something to propose

    if (status.ahead > 0) {
      throw new BadRequestException(
        `\`${branch}\` has ${status.ahead} commit(s) that haven't been pushed yet, so GitHub can't see them. ` +
          `Push the branch from the Git panel, then create the pull request.`
      );
    }

    if (changed > 0) {
      const names = status.files
        .slice(0, 5)
        .map((f) => f.path)
        .join(", ");
      const more = changed > 5 ? ` (+${changed - 5} more)` : "";
      throw new BadRequestException(
        `Nothing is committed on \`${branch}\` yet, so there is nothing to open a pull request with. ` +
          `${changed} file(s) have uncommitted changes: ${names}${more}. ` +
          `Commit them from the Git panel (or ask the agent to commit), then create the PR.`
      );
    }

    throw new BadRequestException(
      `\`${branch}\` has no changes compared to \`${status.baseBranch ?? "the base branch"}\` — ` +
        `there is nothing to propose in a pull request yet.`
    );
  }

  async createPullRequest(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string,
    body: CreatePullRequestDto
  ) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    if (!er.branch || !er.baseBranch) {
      throw new BadRequestException("Branch info missing");
    }
    const locator = parseGithubUrl(er.repo.url);
    if (!locator) {
      throw new BadRequestException("Repo URL is not a recognized GitHub URL");
    }
    const token = await this.workspaceGithubToken(workspaceId);
    if (!token) {
      throw new BadRequestException("No GitHub token configured for this workspace");
    }

    // Pre-flight, so the common failures are explained here instead of coming
    // back as GitHub's 422 "No commits between main and env/…" — which is
    // accurate and tells you nothing about what to do. The usual cause is that
    // an agent edited files and nobody committed them: the change is live in
    // the running env (bind mount + hot reload), so it LOOKS done, while git
    // still sees a branch identical to its base.
    // Push first when the branch has local-only commits. Asking someone who
    // just clicked "Create pull request" to go press a different button first
    // is a step with no decision in it — the intent is already unambiguous,
    // and this is what `gh pr create` does too. assertBranchHasSomethingToMerge
    // still runs afterwards and still explains the genuinely empty cases.
    const preStatus = await this.status.repoStatus(userId, workspaceId, envId, envRepoId).catch(() => null);
    if (preStatus && preStatus.ahead > 0) {
      await this.push(userId, workspaceId, envId, envRepoId);
    }

    await this.assertBranchHasSomethingToMerge(userId, workspaceId, envId, envRepoId, er.branch);

    const title = (body.title || "").trim() || `[withvibe] ${er.branch}`;
    const description = (body.body || "").trim();

    return this.github.createPullRequest(token, locator, {
      title,
      body: description,
      head: er.branch,
      base: er.baseBranch,
    });
  }

  // ---- merge to base (skip PR) ---------------------------------------

  async mergeToBase(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string
  ): Promise<{ sha: string; merged: boolean; message?: string }> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const workspace = await this.prisma.client.workspace.findUnique({
      where: { id: workspaceId },
      select: { allowDirectMerge: true },
    });
    if (!workspace?.allowDirectMerge) {
      throw new ForbiddenException("Direct merge is not enabled for this workspace");
    }

    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    if (!er.branch || !er.baseBranch) {
      throw new BadRequestException("Branch info missing");
    }
    const locator = parseGithubUrl(er.repo.url);
    if (!locator) {
      throw new BadRequestException("Repo URL is not a recognized GitHub URL");
    }
    const token = await this.workspaceGithubToken(workspaceId);
    if (!token) {
      throw new BadRequestException("No GitHub token configured for this workspace");
    }

    return this.github.mergeToBase(token, locator, { base: er.baseBranch, head: er.branch });
  }

  // ---- AI commit-message suggestion ----------------------------------

  async suggestCommitMessage(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string
  ): Promise<{ message: string }> {
    const { text } = await this.status.repoDiff(userId, workspaceId, envId, envRepoId);
    if (!text.trim()) {
      throw new BadRequestException("No changes to summarize");
    }

    // Same resolution order as a chat turn: the person acting, then the
    // workspace, then the server. Reading only the workspace key here meant
    // someone whose own key powers their chat got told the workspace key was
    // broken — a message about a setting they hadn't touched.
    const [ws, actor] = await Promise.all([
      this.prisma.client.workspace.findUnique({
        where: { id: workspaceId },
        select: { anthropicApiKey: true },
      }),
      this.prisma.client.user.findUnique({
        where: { id: userId },
        select: { anthropicApiKey: true },
      }),
    ]);
    const credential =
      actor?.anthropicApiKey?.trim() ||
      ws?.anthropicApiKey?.trim() ||
      process.env.ANTHROPIC_API_KEY ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!credential) {
      throw new BadRequestException("No Anthropic API key configured for this workspace");
    }

    // Cap diff so we never blow past context — keep the first ~30 KB which is
    // usually the meaningful surface.
    const capped = text.length > 30_000 ? text.slice(0, 30_000) + "\n…" : text;

    // Two credential kinds reach this field and they authenticate DIFFERENTLY.
    // A `sk-ant-oat…` OAuth token (what Claude Code subscriptions issue) must
    // go in `Authorization: Bearer` with the oauth beta header; sent as
    // `x-api-key` it returns a flat 401 — which this endpoint then reported as
    // "your key is invalid", even though the same token was driving chat fine
    // through the Agent SDK (which does make the distinction, in
    // ChatStreamService.buildAnthropicEnv).
    const client = createAnthropicClient(credential);
    let resp;
    try {
      resp = await client.messages.create({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 200,
        system:
          "You write concise, conventional git commit messages. Output ONLY the commit message — no preamble, no quotes, no markdown. First line ≤72 chars in conventional-commit style (feat:/fix:/refactor:/docs:/chore:). If the change is multi-faceted, add a short body after a blank line.",
        messages: [
          {
            role: "user",
            content: `Summarize this diff as a commit message:\n\n${capped}`,
          },
        ],
      });
    } catch (err) {
      // Anthropic SDK throws APIError with `status`; surface 401/403 as
      // actionable hints rather than leaking raw JSON to the toast.
      const status =
        err && typeof err === "object" && "status" in err ? Number((err as { status?: number }).status) : null;
      if (status === 401 || status === 403) {
        throw new BadRequestException(
          "Anthropic API key is invalid or unauthorized. Update it in Workspace → Settings → AI."
        );
      }
      throw new BadRequestException(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const block = resp.content.find((c) => c.type === "text");
    const message = block && block.type === "text" ? block.text.trim() : "";
    if (!message) throw new BadRequestException("AI returned no message");
    return { message };
  }
}
