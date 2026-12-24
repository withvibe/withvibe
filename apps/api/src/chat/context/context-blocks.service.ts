import { Injectable } from "@nestjs/common";
import * as path from "node:path";
import { EnvKnowledgeService } from "../env-knowledge.service";
import { WorkspaceKnowledgeService } from "../workspace-knowledge.service";
import { MemberMemoryService } from "../member-memory.service";
import type { ContextMember, PhaseFn } from "./mcp-assembly.service";

export type ExtraContextSummary = {
  name: string;
  localPath: string;
  fileCount: number;
};

/**
 * Walk `<envDir>/extracontext/` and return one summary row per top-level
 * subdirectory (folder users uploaded, plus the AI-managed `ai/` folder).
 * Loose files at the root are bucketed under a synthetic `(root files)`
 * row so they still show up in the prompt and as additionalDirectories
 * never include the env root itself.
 */
async function summarizeExtraContext(rootAbs: string): Promise<ExtraContextSummary[]> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  let entries: import("node:fs").Dirent[];
  try {
    entries = (await fs.readdir(rootAbs, {
      withFileTypes: true,
      encoding: "utf8",
    })) as import("node:fs").Dirent[];
  } catch {
    return [];
  }
  const out: ExtraContextSummary[] = [];
  let looseFiles = 0;
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) {
      const dirAbs = path.join(rootAbs, e.name);
      out.push({
        name: e.name,
        localPath: dirAbs,
        fileCount: await countFiles(dirAbs),
      });
    } else if (e.isFile()) {
      looseFiles += 1;
    }
  }
  if (looseFiles > 0) {
    out.push({
      name: "(root files)",
      localPath: rootAbs,
      fileCount: looseFiles,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function countFiles(absDir: string): Promise<number> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const stack: string[] = [absDir];
  let n = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = (await fs.readdir(dir, {
        withFileTypes: true,
        encoding: "utf8",
      })) as import("node:fs").Dirent[];
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const child = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(child);
      else if (e.isFile()) n += 1;
    }
  }
  return n;
}

export type ContextBlocksInput = {
  envId: string;
  envDir: string;
  workspaceId: string;
  speakerUserId: string;
  /** From McpAssembly — non-null only for clone sessions. */
  cloneOwnerUserId: string | null;
  members: ContextMember[];
  displayNameFor: (userId: string, name: string | null, email: string) => string;
  phase: PhaseFn;
};

export type ContextBlocks = {
  workspaceKnowledgeBlock: string;
  envKnowledgeBlock: string;
  memberMemoryBlock: string;
  cloneOwnerDisplayName: string | null;
  cloneOwnerMemoryBlock: string;
  extraContext: ExtraContextSummary[];
  extraContextBlock: string;
};

@Injectable()
export class ContextBlocksService {
  constructor(
    private readonly envKnowledge: EnvKnowledgeService,
    private readonly workspaceKnowledge: WorkspaceKnowledgeService,
    private readonly memberMemory: MemberMemoryService
  ) {}

  async load(input: ContextBlocksInput): Promise<ContextBlocks> {
    const { envId, envDir, workspaceId, speakerUserId, cloneOwnerUserId, members, displayNameFor, phase } = input;

    const workspaceKnowledgeRows = await phase("load-workspace-knowledge", () =>
      this.workspaceKnowledge.load(workspaceId)
    );
    const workspaceKnowledgeBlock = workspaceKnowledgeRows.length
      ? workspaceKnowledgeRows
          .map((k) => `- **${k.title}** — ${k.description}\n  ${k.content.replace(/\n/g, "\n  ")}`)
          .join("\n")
      : "(none yet — save cross-env facts with `save_workspace_knowledge` when you learn something team-wide that applies across every env)";

    const envKnowledgeRows = await phase("load-env-knowledge", () => this.envKnowledge.load(envId));
    const envKnowledgeBlock = envKnowledgeRows.length
      ? envKnowledgeRows
          .map((k) => `- **${k.title}** — ${k.description}\n  ${k.content.replace(/\n/g, "\n  ")}`)
          .join("\n")
      : "(none yet — save env-specific facts with `save_env_knowledge` when something only applies to THIS env — not team rules)";

    const memberMemoryRows = await phase("load-member-memory", () =>
      this.memberMemory.load(speakerUserId, workspaceId)
    );
    const memberMemoryBlock = memberMemoryRows.length
      ? memberMemoryRows
          .map((m) => `- **${m.title}** — ${m.description}\n  ${m.content.replace(/\n/g, "\n  ")}`)
          .join("\n")
      : "(none yet — save private notes about this speaker with `save_member_memory` when you learn something worth remembering next time)";

    // For non-owner clone sessions, also load the clone owner's memory so the
    // clone can embody them. READ-ONLY here — only the owner writes.
    const cloneOwnerMember =
      cloneOwnerUserId && cloneOwnerUserId !== speakerUserId
        ? members.find((m) => m.userId === cloneOwnerUserId)
        : null;
    const cloneOwnerMemoryRows = cloneOwnerMember
      ? await phase("load-clone-owner-memory", () => this.memberMemory.load(cloneOwnerMember.userId, workspaceId))
      : [];
    const cloneOwnerDisplayName = cloneOwnerMember
      ? displayNameFor(cloneOwnerMember.userId, cloneOwnerMember.user.name, cloneOwnerMember.user.email)
      : null;
    const cloneOwnerMemoryBlock =
      cloneOwnerMember && cloneOwnerMemoryRows.length
        ? cloneOwnerMemoryRows
            .map((m) => `- **${m.title}** — ${m.description}\n  ${m.content.replace(/\n/g, "\n  ")}`)
            .join("\n")
        : cloneOwnerMember
          ? "(no notes yet about the clone owner)"
          : "";

    // Extra-context tree — scan `<envDir>/extracontext/` directly. Disk is the
    // single source of truth (no Attachment metadata table). The AI's own
    // deliverables convention-folder (`extracontext/ai/`) is just another
    // child here.
    const extraContext = await summarizeExtraContext(path.join(envDir, "extracontext"));
    const extraContextBlock =
      extraContext.length > 0
        ? extraContext
            .map((c) => `- ${c.name}/ (${c.fileCount} file${c.fileCount === 1 ? "" : "s"}) — ${c.localPath}`)
            .join("\n")
        : "(no extra context yet — user can upload from the Extra Context tab; AI deliverables land under ./extracontext/ai/)";

    return {
      workspaceKnowledgeBlock,
      envKnowledgeBlock,
      memberMemoryBlock,
      cloneOwnerDisplayName,
      cloneOwnerMemoryBlock,
      extraContext,
      extraContextBlock,
    };
  }
}
