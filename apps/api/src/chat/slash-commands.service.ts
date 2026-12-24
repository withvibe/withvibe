import { Injectable, NotFoundException } from "@nestjs/common";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { EnvCloneService } from "../env-clones/env-clone.service";

/** One entry in the `/` menu. Mirrors the SDK's `SlashCommand` plus a source. */
export type SlashCommandInfo = {
  /** Without the leading slash. Namespaced as `dir:name` for nested dirs. */
  name: string;
  description: string;
  /** e.g. `<path>`. Empty when the command takes no argument. */
  argumentHint: string;
  /** `withvibe` — shipped by us. `project` — found in the customer's repo. */
  source: "withvibe" | "project";
};

/**
 * Commands we write into every env. They are real `.claude/commands/*.md`
 * files rather than prompt text, because that is the only form the Agent SDK
 * actually expands: a message beginning with `/review` is rewritten into the
 * file's body before the model ever sees it.
 *
 * Deliberately few. A long built-in list buries whatever the customer's own
 * repo defines, and their commands are the ones worth surfacing.
 */
const BUILT_INS: { name: string; description: string; argumentHint: string; body: string }[] = [
  {
    name: "review",
    description: "Review the uncommitted changes in this environment before a PR",
    argumentHint: "",
    body: `Review the work in progress in this environment.

Start from \`git status\` and \`git diff\` against the base branch — not against
the first commit. If \`git merge-base\` fails, say so rather than reviewing the
wrong range.

Report, in this order: anything that would break at runtime, anything that
changes behaviour the caller did not ask for, then style. Quote the file and
line for each. If the diff is clean, say that in one line — do not pad.`,
  },
  {
    name: "test",
    description: "Find and run this project's test suite, then report what failed",
    argumentHint: "[path or pattern]",
    body: `Run the tests for this project.

Work out the test command from the repo itself (package.json scripts, Makefile,
pytest.ini, *.csproj …) rather than guessing. $ARGUMENTS, if given, narrows what
to run.

Report the real output: counts, and the failing cases with their messages. If
the suite cannot run here — a missing toolchain, a service that is not up — say
exactly what is missing instead of reporting a pass.`,
  },
  {
    name: "explain",
    description: "Explain how a file, module or flow works",
    argumentHint: "<path or topic>",
    body: `Explain: $ARGUMENTS

Read the code before describing it. Lead with what it is for and who calls it,
then the control flow, then the parts that would surprise a reader. Point to
files and line numbers. Mark anything you inferred but could not confirm.`,
  },
  {
    name: "doc",
    description: "Write a project document — PRD, tech spec, ADR, runbook, test plan…",
    argumentHint: "<prd|spec|adr|runbook|test-plan|release-notes> <subject>",
    body: `Produce a document: $ARGUMENTS

First look for a workspace skill describing how documents are written here —
format, sections, where they live — and follow it over anything else.

Write it under \`./extracontext/ai/\`. Research the actual code and
configuration before writing; mark what you could not confirm rather than
filling the gap. Length is not quality.`,
  },
  {
    name: "catchup",
    description: "Summarize what changed in this environment recently",
    argumentHint: "[since]",
    body: `Summarize recent activity in this environment. $ARGUMENTS, if given,
bounds the window (e.g. "today", "since Monday").

Use git history, the environment's running services, and anything recorded in
the environment knowledge. Group by theme, not by commit. Say plainly what is
unfinished.`,
  },
];

@Injectable()
export class SlashCommandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly envClones: EnvCloneService
  ) {}

  /**
   * Write the built-ins into `<envDir>/.claude/commands/`. Called once per
   * turn from the context build, alongside skill materialization.
   *
   * Unlike skills this does NOT clobber the directory: the customer's repo may
   * have its own commands checked in there, and deleting them would be a
   * surprising thing for us to do to their working tree.
   */
  async materialize(envDir: string): Promise<void> {
    const dir = path.join(envDir, ".claude", "commands");
    await mkdir(dir, { recursive: true });
    await Promise.all(
      BUILT_INS.map((c) => {
        const frontmatter = [
          "---",
          `description: ${yamlEscape(c.description)}`,
          ...(c.argumentHint ? [`argument-hint: ${yamlEscape(c.argumentHint)}`] : []),
          "---",
          "",
        ].join("\n");
        return writeFile(path.join(dir, `${c.name}.md`), frontmatter + c.body + "\n", "utf-8");
      })
    );
  }

  /** The `/` menu for one env: built-ins plus whatever the repo defines. */
  async list(userId: string, workspaceId: string, envId: string): Promise<{ commands: SlashCommandInfo[] }> {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }

    const envDir = this.envClones.envDir(workspaceId, envId);
    const builtInNames = new Set(BUILT_INS.map((c) => c.name));
    const onDisk = await this.scan(path.join(envDir, ".claude", "commands"), "");

    const commands: SlashCommandInfo[] = [
      ...BUILT_INS.map((c) => ({
        name: c.name,
        description: c.description,
        argumentHint: c.argumentHint,
        source: "withvibe" as const,
      })),
      // A repo command whose name collides with a built-in is already on disk
      // as our file — we wrote it. Dropping it here avoids showing it twice.
      ...onDisk.filter((c) => !builtInNames.has(c.name)),
    ];
    commands.sort((a, b) => a.name.localeCompare(b.name));
    return { commands };
  }

  /**
   * Walk `.claude/commands/`. Nested directories namespace the command the way
   * Claude Code does it: `commands/db/reset.md` is `/db:reset`.
   */
  private async scan(dir: string, prefix: string): Promise<SlashCommandInfo[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return []; // No commands dir — not an error, just nothing to show.
    }

    const out: SlashCommandInfo[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        out.push(...(await this.scan(path.join(dir, entry.name), `${prefix}${entry.name}:`)));
        continue;
      }
      if (!entry.name.endsWith(".md")) continue;
      const name = `${prefix}${entry.name.slice(0, -3)}`;
      const meta = await this.readMeta(path.join(dir, entry.name));
      out.push({ name, source: "project", ...meta });
    }
    return out;
  }

  /** Frontmatter only — the body is for the model, not for a menu row. */
  private async readMeta(file: string): Promise<{ description: string; argumentHint: string }> {
    let text: string;
    try {
      text = await readFile(file, "utf-8");
    } catch {
      return { description: "", argumentHint: "" };
    }
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!match) {
      // No frontmatter: use the first non-empty line, so an undocumented
      // command still reads as something rather than as a blank row.
      const first = text.split("\n").find((l) => l.trim().length > 0) ?? "";
      return { description: first.trim().slice(0, 120), argumentHint: "" };
    }
    const fields = match[1]!;
    return {
      description: yamlValue(fields, "description").slice(0, 200),
      argumentHint: yamlValue(fields, "argument-hint").slice(0, 60),
    };
  }
}

function yamlValue(block: string, key: string): string {
  const re = new RegExp(`^${key}\\s*:\\s*(.*)$`, "m");
  const raw = re.exec(block)?.[1]?.trim() ?? "";
  return raw.replace(/^["'](.*)["']$/, "$1");
}

/** Quote anything that would otherwise change the meaning of a YAML scalar. */
function yamlEscape(value: string): string {
  return /[:#"'\n]/.test(value) ? JSON.stringify(value) : value;
}
