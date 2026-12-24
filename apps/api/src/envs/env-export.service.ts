import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { execFile } from "child_process";
import { promisify } from "util";

const execGit = promisify(execFile);
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { TemplateMaterializerService } from "../templates/template-materializer.service";

/** Export side of envs: the local-run bundle and its readiness report. */
@Injectable()
export class EnvExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly templateMaterializer: TemplateMaterializerService
  ) {}

  /**
   * Produce everything the CLI needs to stand up this env on a user machine.
   * Works for envs of any `mode`; the CLI just receives data and never touches
   * server-side state. Port allocation happens locally on the user's machine.
   */
  async localBundle(userId: string, envId: string) {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      include: {
        envRepos: {
          include: {
            repo: { select: { id: true, name: true, url: true } },
          },
        },
      },
    });
    if (!env || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
    await this.access.member(userId, env.workspaceId);

    const templateVars = this.parseTemplateVars(env.templateVars);

    let bundle:
      | {
          kind: "template";
          composeFile: string;
          resolvedVars: Record<string, string>;
          portKeys: string[];
          assets: { path: string; content: string; isTemplate: boolean }[];
        }
      | { kind: "custom"; composeFile: string }
      | { kind: "none" };
    if (env.templateId) {
      bundle = await this.templateMaterializer.renderBundleForTemplate({
        templateId: env.templateId,
        workspaceId: env.workspaceId,
        userVars: templateVars,
      });
    } else if (env.composeFile) {
      bundle = { kind: "custom", composeFile: env.composeFile };
    } else {
      bundle = { kind: "none" };
    }

    return {
      env: {
        id: env.id,
        title: env.title,
        description: env.description,
        workspaceId: env.workspaceId,
      },
      repos: env.envRepos.map((er) => {
        if (!er.branch) {
          throw new BadRequestException(
            `Env branch not yet created for repo "${er.repo.name}" — wait for the server clone to finish before exporting.`
          );
        }
        return {
          name: er.repo.name,
          url: er.repo.url,
          branch: er.branch,
        };
      }),
      bundle,
    };
  }

  /**
   * Inspect each env clone on the server to surface uncommitted/unpushed work
   * before the CLI exports. The CLI clones from GitHub, so anything not
   * committed and pushed to `origin/<branch>` will not appear locally.
   */
  async exportReadiness(userId: string, envId: string) {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      include: {
        envRepos: {
          include: { repo: { select: { name: true } } },
        },
      },
    });
    if (!env || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
    await this.access.member(userId, env.workspaceId);

    const repos = await Promise.all(
      env.envRepos.map(async (er) => {
        const name = er.repo.name;
        const branch = er.branch;
        if (!branch) {
          return {
            name,
            branch: null,
            uncommitted: 0,
            unpushed: 0,
            error: "Env branch not yet created on the server.",
          };
        }
        if (!er.envClonePath) {
          return {
            name,
            branch,
            uncommitted: 0,
            unpushed: 0,
            error: "Server clone not ready yet.",
          };
        }
        try {
          const cwd = er.envClonePath;
          const opts = { timeout: 10_000 };
          const { stdout: status } = await execGit("git", ["-C", cwd, "status", "--porcelain"], opts);
          const uncommitted = status
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean).length;

          await execGit("git", ["-C", cwd, "fetch", "origin", branch], {
            ...opts,
            timeout: 30_000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          }).catch(() => {});

          let unpushed = 0;
          try {
            const { stdout: ahead } = await execGit(
              "git",
              ["-C", cwd, "rev-list", "--count", `origin/${branch}..HEAD`],
              opts
            );
            unpushed = parseInt(ahead.trim(), 10) || 0;
          } catch {
            unpushed = 0;
          }

          return { name, branch, uncommitted, unpushed, error: null };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            name,
            branch,
            uncommitted: 0,
            unpushed: 0,
            error: `git inspection failed: ${msg}`,
          };
        }
      })
    );

    const ready = repos.every((r) => !r.error && r.uncommitted === 0 && r.unpushed === 0);

    return { ready, repos };
  }

  private parseTemplateVars(raw: unknown): Record<string, string> {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new BadRequestException("templateVars must be an object mapping variable key to string value");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== "string") {
        throw new BadRequestException(`templateVars["${k}"] must be a string`);
      }
      out[k] = v;
    }
    return out;
  }
}
