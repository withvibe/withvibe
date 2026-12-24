import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { GitTargetsService } from "./git-targets.service";
import { parseGithubUrl } from "./github-api.client";
import type { GitRepoTarget } from "./git-exec";

export type RepoStatus = {
  envRepoId: string;
  name: string;
  branch: string | null;
  baseBranch: string | null;
  branchUrl: string | null;
  envCloneStatus: string;
  ready: boolean;
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  ahead: number;
  behind: number;
  hasRemote: boolean;
  files: { path: string; index: string; workTree: string }[];
};

/**
 * Read-only git views: per-repo status, the env-wide summary, the uncommitted
 * diff, and the commits-since-base history. Nothing in here mutates a
 * repository.
 */
@Injectable()
export class GitStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly targets: GitTargetsService
  ) {}

  // ---- status ---------------------------------------------------------

  async repoStatus(userId: string, workspaceId: string, envId: string, envRepoId: string): Promise<RepoStatus> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    return this.computeStatus(er, userId);
  }

  async envSummary(userId: string, workspaceId: string, envId: string) {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const [ers, workspace] = await Promise.all([
      this.prisma.client.envRepo.findMany({
        where: { envId },
        include: { repo: true },
      }),
      this.prisma.client.workspace.findUnique({
        where: { id: workspaceId },
        select: { allowDirectMerge: true },
      }),
    ]);
    const repos: RepoStatus[] = [];
    for (const er of ers) {
      repos.push(await this.computeStatus(er, userId));
    }
    return {
      repos,
      allowDirectMerge: Boolean(workspace?.allowDirectMerge),
    };
  }

  private async computeStatus(
    er: {
      id: string;
      envId: string;
      branch: string | null;
      baseBranch: string | null;
      envClonePath: string | null;
      envCloneStatus: string;
      repo: { name: string; url: string };
    },
    userId: string
  ): Promise<RepoStatus> {
    const git = await this.targets.targetFor(er, userId);
    const locator = parseGithubUrl(er.repo.url);
    const branchUrl =
      locator && er.branch
        ? `https://github.com/${locator.owner}/${locator.repo}/tree/${encodeURIComponent(er.branch)}`
        : null;
    const base: RepoStatus = {
      envRepoId: er.id,
      name: er.repo.name,
      branch: er.branch,
      baseBranch: er.baseBranch,
      branchUrl,
      // On a Fargate env the host-clone fields are meaningless — the only
      // clone is the one inside the task — so report what is actually true of
      // the repository the user is looking at.
      envCloneStatus: git?.kind === "sandbox" ? "ready" : er.envCloneStatus,
      ready: Boolean(git),
      dirty: false,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      ahead: 0,
      behind: 0,
      hasRemote: false,
      files: [],
    };
    if (!git) return base;

    const porcelain = await this.targets.tryRun(git, ["status", "--porcelain=v1"]);
    if (porcelain == null) return base;

    const files: RepoStatus["files"] = [];
    for (const line of porcelain.split("\n")) {
      if (!line) continue;
      const index = line[0] ?? " ";
      const workTree = line[1] ?? " ";
      const path = line.slice(3);
      files.push({ path, index, workTree });
      if (index !== " " && index !== "?") base.staged++;
      if (workTree !== " " && workTree !== "?") base.unstaged++;
      if (index === "?" && workTree === "?") base.untracked++;
    }
    base.files = files;
    base.dirty = files.length > 0;

    // ahead/behind vs the *remote-tracking* branch so that already-pushed
    // commits don't show up as "unpushed". Order of preference:
    //   1. `@{u}` — proper upstream tracking.
    //   2. `origin/<branch>` — same-name remote branch exists (was pushed,
    //      even if tracking wasn't wired up — common when push used a URL
    //      rather than a named remote).
    //   3. `origin/<base>` — last-resort fallback so a never-pushed branch
    //      still reports its commits-vs-base count.
    const upstream = await this.targets.tryRun(git, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    let compareRef: string | null = null;
    let remoteKnown = false;
    if (upstream && upstream.trim()) {
      compareRef = upstream.trim();
      remoteKnown = true;
    } else if (er.branch) {
      const sameName = await this.targets.tryRun(git, [
        "rev-parse",
        "--verify",
        "-q",
        `refs/remotes/origin/${er.branch}`,
      ]);
      if (sameName && sameName.trim()) {
        compareRef = `origin/${er.branch}`;
        remoteKnown = true;
      }
    }
    if (!compareRef && er.baseBranch) {
      compareRef = `origin/${er.baseBranch}`;
    }

    if (compareRef) {
      const counts = await this.targets.tryRun(git, ["rev-list", "--left-right", "--count", `${compareRef}...HEAD`]);
      if (counts) {
        const [b, a] = counts
          .trim()
          .split(/\s+/)
          .map((n) => Number(n) || 0);
        base.behind = b;
        base.ahead = a;
      }
      base.hasRemote = remoteKnown;
    }

    return base;
  }

  // ---- diff -----------------------------------------------------------

  async repoDiff(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string
  ): Promise<{ text: string; baseRef: string }> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    const git = await this.targets.targetFor(er, userId);
    if (!git) {
      return { text: "", baseRef: "" };
    }
    const baseRef = er.baseBranch ? `origin/${er.baseBranch}` : "HEAD";
    // Only currently-uncommitted changes: working tree vs HEAD + untracked.
    // Committed-since-base lives in the History view, not the diff.
    const working = (await this.targets.tryRun(git, ["diff", "HEAD", "--no-color"])) ?? "";
    const untracked = await this.untrackedAsDiff(git);
    const combined = [working, untracked].filter(Boolean).join("\n");
    // git diff drops content for some file kinds (binaries, mode-only changes,
    // some symlink swaps) — they appear in `git status` but produce no
    // `diff --git` block, so the FE diff list silently misses them. Reconcile
    // status against the produced diff and synthesize placeholder blocks for
    // anything missing, so the file shows up in the diff list (with an
    // empty-hunks "No preview" body on the FE).
    const placeholders = await this.synthesizeMissingDiffEntries(git, combined);
    const text = placeholders ? `${combined}\n${placeholders}` : combined;
    return { text, baseRef };
  }

  /**
   * Returns synthetic `diff --git` blocks for any path in `git status` that's
   * not already represented in `existingDiff`. The blocks contain no hunks —
   * the FE's diff parser yields a FileDiff entry with `hunks: []`, and the FE
   * renders an explanatory empty-state instead of silently hiding the file.
   */
  private async synthesizeMissingDiffEntries(git: GitRepoTarget, existingDiff: string): Promise<string> {
    const porcelain = await this.targets.tryRun(git, ["status", "--porcelain=v1"]);
    if (!porcelain) return "";

    // Paths that already appear in the diff text (extracted from
    // `diff --git a/<old> b/<new>` lines).
    const presentPaths = new Set<string>();
    for (const line of existingDiff.split("\n")) {
      if (!line.startsWith("diff --git ")) continue;
      const m = line.match(/ b\/(.+)$/);
      if (m) presentPaths.add(m[1]);
    }

    // Parse the porcelain. Format: `XY <path>` or `XY <old> -> <new>` for
    // renames. Untracked files have XY = "??".
    const missing: Array<{ path: string; reason: string }> = [];
    for (const line of porcelain.split("\n")) {
      if (!line) continue;
      const xy = line.slice(0, 2);
      const rest = line.slice(3);
      const renameIdx = rest.indexOf(" -> ");
      const path = renameIdx >= 0 ? rest.slice(renameIdx + 4) : rest;
      if (presentPaths.has(path)) continue;
      let reason = "no preview";
      if (xy.includes("D")) reason = "deleted (no preview)";
      else if (xy.includes("R")) reason = "renamed (no content diff)";
      else if (xy === "??") reason = "untracked binary or empty (no preview)";
      else reason = "binary or mode-only change (no preview)";
      missing.push({ path, reason });
    }
    if (missing.length === 0) return "";

    // Synthesize parseable `diff --git` blocks. The FE parser only needs the
    // `diff --git` line to create a FileDiff entry; the comment line is
    // ignored because it doesn't match any other parser branch.
    return missing.map((m) => `diff --git a/${m.path} b/${m.path}\n# withvibe-placeholder: ${m.reason}`).join("\n");
  }

  private async untrackedAsDiff(git: GitRepoTarget): Promise<string> {
    const lsFiles = await this.targets.tryRun(git, ["ls-files", "--others", "--exclude-standard"]);
    if (!lsFiles) return "";
    const paths = lsFiles
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (paths.length === 0) return "";
    const parts: string[] = [];
    for (const p of paths) {
      const piece = await this.targets.tryRun(git, ["diff", "--no-index", "--no-color", "/dev/null", p]);
      if (piece) parts.push(piece);
    }
    return parts.join("\n");
  }

  // ---- history --------------------------------------------------------

  async repoHistory(
    userId: string,
    workspaceId: string,
    envId: string,
    envRepoId: string
  ): Promise<{
    commits: {
      sha: string;
      shortSha: string;
      subject: string;
      author: string;
      timestamp: number;
      url: string | null;
    }[];
  }> {
    await this.targets.assertEnv(userId, workspaceId, envId);
    const er = await this.targets.loadEnvRepo(envId, envRepoId);
    const git = await this.targets.targetFor(er, userId);
    if (!git || !er.baseBranch) {
      return { commits: [] };
    }
    // NUL separator between records + ASCII Unit Separator (\x1f) between
    // fields so commit subjects containing any other char pass through clean.
    const raw = await this.targets.tryRun(git, [
      "log",
      `origin/${er.baseBranch}..HEAD`,
      "--pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s%x00",
      "--no-color",
    ]);
    if (!raw) return { commits: [] };

    const locator = parseGithubUrl(er.repo.url);
    const commits = raw
      .split("\x00")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((entry) => {
        const [sha, shortSha, author, at, subject] = entry.split("\x1f");
        return {
          sha: sha ?? "",
          shortSha: shortSha ?? "",
          subject: subject ?? "",
          author: author ?? "",
          timestamp: Number(at) * 1000,
          url: locator ? `https://github.com/${locator.owner}/${locator.repo}/commit/${sha}` : null,
        };
      });
    return { commits };
  }
}
