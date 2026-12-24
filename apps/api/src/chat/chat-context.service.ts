import { Injectable } from "@nestjs/common";
import { mkdir } from "fs/promises";
import * as path from "node:path";
import { ensureEnvDir } from "../common/repo-base-dir";
import type {
  AgentDefinition,
  McpHttpServerConfig,
  McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { displayName, type DisplayMember, type ChatEngine, type ComputeTarget } from "@withvibe/db";
import { type ChatMode, parseChatMode } from "./chat-mode";
import { sandboxRepoPath } from "../git/git-exec";
import { PrismaService } from "../prisma/prisma.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { MemoryMirrorService } from "./memory-mirror.service";
import { McpTokenService } from "../mcp-bridge/mcp-token.service";
import { McpAssemblyService } from "./context/mcp-assembly.service";
import { ContextBlocksService } from "./context/context-blocks.service";
import { SlashCommandsService } from "./slash-commands.service";
import {
  positionsLabels,
  renderTemplateBlock,
  renderServicesBlock,
  renderDatabasesBlock,
  renderSubagentBriefing,
} from "./context/prompt-template";
import {
  communicationTierFor,
  escalationContactsFrom,
  renderCommunicationBlock,
} from "./context/communication-profile";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

export type ChatContext = {
  systemAppend: string;
  /** Markdown header (e.g. `**Speaker:** Alice — Engineer`) prepended to every outgoing user message so resumed sessions retain speaker attribution across turns. */
  speakerHeader: string;
  cwd: string;
  additionalDirectories: string[];
  anthropicApiKey: string | null;
  mcpServers: Record<string, McpSdkServerConfigWithInstance | McpHttpServerConfig>;
  extraAllowedTools: string[];
  disallowedTools: string[];
  /** Sub-agents available to the orchestrator (main chat without a bound agent). */
  subagents: Record<string, AgentDefinition>;
  /** True iff we materialized skills into .claude/skills for any agent this turn. */
  hasSkills: boolean;
  agent: {
    agentId: string;
  } | null;
  /** Workspace-level debug mode — enables extra SDK event logging + UI debug panel. */
  debugMode: boolean;
  /** Env-level engine selector — agent_sdk (in-process) vs. claude_code (runner container). */
  chatEngine: ChatEngine;
  /** Where the env's containers run. Fargate envs must never execute the AI
   * on the platform host — engines branch on this. */
  computeTarget: ComputeTarget;
  /** Per-env model override ("auto" | concrete model id | null = inherit). */
  envModelChoice: string | null;
  /** Workspace default model ("auto" | concrete model id). */
  workspaceDefaultModel: string;
  /**
   * Short-lived bearer token the Claude Code runner container presents when
   * calling /api/mcp/:serverName. Always minted — even for the Agent SDK
   * engine — so callers can flip engines without rebuilding context.
   */
  mcpBridgeToken: string;
  /** Env + session identity — the Claude Code engine uses these to load + persist `claudeSessionId`. */
  envId: string;
  workspaceId: string;
  sessionId: string | null;
  /**
   * How this session works: "build" | "plan" | "docs". Enforced at the tool
   * layer, not asked for in the prompt.
   */
  mode: ChatMode;
  /** Whoever is speaking this turn — the only person allowed to answer an `AskUserQuestion`. */
  speakerUserId: string;
};

@Injectable()
export class ChatContextService {
  constructor(
    @InjectPinoLogger(ChatContextService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly envClones: EnvCloneService,
    private readonly memoryMirror: MemoryMirrorService,
    private readonly mcpTokens: McpTokenService,
    private readonly mcpAssembly: McpAssemblyService,
    private readonly contextBlocks: ContextBlocksService,
    private readonly slashCommands: SlashCommandsService
  ) {}

  async build(envId: string, speakerUserId: string, sessionId: string | null = null): Promise<ChatContext> {
    const buildStart = Date.now();
    const phase = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
      const t0 = Date.now();
      try {
        return await fn();
      } finally {
        this.logger.info(`[ctx-build] ${label} took ${Date.now() - t0}ms (env=${envId})`);
      }
    };

    const env = await phase("fetch-env", () =>
      this.prisma.client.env.findUnique({
        where: { id: envId },
        include: {
          workspace: true,
          envRepos: { include: { repo: { include: { clone: true } } } },
          template: {
            select: { slug: true, name: true, variables: true },
          },
          allocatedPorts: {
            select: { key: true, hostPort: true },
            orderBy: { key: "asc" },
          },
        },
      })
    );
    if (!env) throw new Error("Env not found");

    // The mode belongs to the session, not the env or the user: you plan one
    // piece of work, then build it.
    const sessionMode: ChatMode = sessionId
      ? parseChatMode(
          (
            await phase("fetch-session-mode", () =>
              this.prisma.client.chatSession.findUnique({
                where: { id: sessionId },
                select: { mode: true },
              })
            )
          )?.mode
        )
      : "build";

    const members = await phase("fetch-members", () =>
      this.prisma.client.workspaceMember.findMany({
        where: { workspaceId: env.workspaceId },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              positions: true,
              bio: true,
              anthropicApiKey: true,
            },
          },
        },
      })
    );

    const speakerMember = members.find((m) => m.userId === speakerUserId);
    const speakerName = speakerMember?.user.name || speakerMember?.user.email || "Unknown";
    const otherMembers = members.filter((m) => m.userId !== speakerUserId);

    const displayScope: DisplayMember[] = members.map((m) => ({
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
    }));
    const displayNameFor = (userId: string, name: string | null, email: string) =>
      displayName({ userId, name, email }, displayScope);

    // History across turns is now owned by the Agent SDK via `resume:`. We no
    // longer flatten the transcript into the system prompt or maintain our own
    // summary rows — the SDK's built-in compaction handles long sessions.
    // Anthropic key resolution: the speaker's personal key (set on /account)
    // wins, then the workspace key, then the server env. This lets a member
    // spend their own credits while the workspace key remains the shared
    // fallback. (Exhaustion auto-fallback — retry on the workspace key when the
    // personal key hits a quota/credit error — is a planned follow-up.)
    const speakerApiKey = speakerMember?.user.anthropicApiKey?.trim() || null;
    const resolvedApiKey = speakerApiKey ?? env.workspace.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY ?? null;

    const envDir = this.envClones.envDir(env.workspaceId, env.id);
    await phase("mkdir-env-dir", () => ensureEnvDir(envDir));
    // AI deliverables convention: anything the AI produces for the user
    // (reports, PDFs, generated docs) goes here. Plain subfolder of the
    // user-facing extracontext/ tree — users can also write/delete here,
    // it's just a documented landing pad.
    const aiDeliverablesDir = path.join(envDir, "extracontext", "ai");
    await phase("mkdir-extracontext-ai", () => mkdir(aiDeliverablesDir, { recursive: true }).then(() => undefined));

    // Slash commands. Written as real files because that is the only form the
    // SDK expands — a turn starting with `/review` is rewritten from the file
    // before the model sees it. Commands the customer's own repo ships under
    // .claude/commands/ are picked up by the same mechanism, for free.
    await phase("materialize-commands", () => this.slashCommands.materialize(envDir));

    // MCP servers + tool policy + agent persona/subagents — the full assembly
    // lives in McpAssemblyService; this facade only threads inputs through.
    const {
      mcpServers,
      extraAllowedTools,
      disallowedTools,
      subagents,
      pluginInstructionBlocks,
      cloneOwnerUserId,
      isNonOwnerCloneSession,
      agentBlock,
      agentConfig,
      hasSkills,
    } = await this.mcpAssembly.assemble({
      env,
      envId,
      envDir,
      sessionId,
      speakerUserId,
      members,
      speakerName,
      displayNameFor,
      phase,
    });

    // Knowledge/memory prompt blocks + the extra-context tree scan.
    const {
      workspaceKnowledgeBlock,
      envKnowledgeBlock,
      memberMemoryBlock,
      cloneOwnerDisplayName,
      cloneOwnerMemoryBlock,
      extraContext,
      extraContextBlock,
    } = await this.contextBlocks.load({
      envId,
      envDir,
      workspaceId: env.workspaceId,
      speakerUserId,
      cloneOwnerUserId,
      members,
      displayNameFor,
      phase,
    });

    // Ensure an env clone for each attached repo so AI edits land on env branch.
    const readyRepos: {
      name: string;
      url: string;
      localPath: string;
      branch: string;
    }[] = [];
    await phase("ensure-env-clones", async () => {
      for (const er of env.envRepos) {
        if (er.repo.clone?.cloneStatus !== "ready") continue;
        const res = await this.envClones.ensureEnvClone(er.id);
        if ("error" in res) continue;
        if ("skipped" in res) {
          // Sandbox env: the repositories are inside the task, cloned there at
          // start. Telling the agent a host path would send it looking in a
          // filesystem it cannot see — and the agent runs IN the sandbox, so
          // the path it needs is the one the sandbox uses.
          readyRepos.push({
            name: er.repo.name,
            url: er.repo.url,
            localPath: sandboxRepoPath(er.repo.name),
            branch: er.branch ?? "(env branch)",
          });
          continue;
        }
        readyRepos.push({
          name: er.repo.name,
          url: er.repo.url,
          localPath: res.localPath,
          branch: res.branch,
        });
      }
    });

    const reposBlock =
      readyRepos.length > 0
        ? readyRepos.map((r) => `- ${r.name} (${r.branch}) — ${r.url}\n  Local path: ${r.localPath}`).join("\n")
        : "(no repositories attached to this env)";

    const teamBlock =
      otherMembers
        .map((m) => {
          const display = displayNameFor(m.userId, m.user.name, m.user.email);
          const email = m.user.email;
          const posLabels = positionsLabels(m.user.positions);
          const pos = posLabels.length ? ` — ${posLabels.join(", ")}` : "";
          const bioLine = m.user.bio ? `\n    About: ${m.user.bio}` : "";
          return `- ${display} <${email}>${pos}${bioLine}`;
        })
        .join("\n") || "(you are the only member)";

    const speakerPosLabels = positionsLabels(speakerMember?.user.positions ?? []);
    const speakerEmail = speakerMember?.user.email ?? "";
    const speakerBio = speakerMember?.user.bio ?? "";
    const speakerDisplay = speakerMember
      ? displayNameFor(speakerMember.userId, speakerMember.user.name, speakerMember.user.email)
      : speakerName;

    // Who the speaker is decides HOW the agent answers, not just its tone. The
    // mapping position → register → what to do / never do / when to escalate
    // lives in communication-profile.ts.
    const speakerTier = communicationTierFor(speakerMember?.user.positions ?? []);
    const escalationContacts = escalationContactsFrom(
      otherMembers.map((m) => ({
        display: displayNameFor(m.userId, m.user.name, m.user.email),
        email: m.user.email,
        positions: m.user.positions,
      }))
    );
    const communicationBlock = renderCommunicationBlock({
      speakerDisplay,
      positionLabels: speakerPosLabels,
      tier: speakerTier,
      escalationContacts,
      engineeringChannel: env.workspace.slackEngineeringChannel,
      // `slack_ask` needs the app-level token for the reply half of the loop;
      // with only a bot token the agent can notify but never hear back, so
      // telling it to "ask and wait" would be a dead end.
      canAskSlack: Boolean(env.workspace.slackBotToken && env.workspace.slackAppToken),
    });

    // Repeated on every user message, so it carries a one-word reminder of the
    // register. The full block above sits once in the system prompt; this is
    // what keeps it from drifting over a long session.
    const speakerHeader = speakerPosLabels.length
      ? `**Speaker:** ${speakerDisplay} — ${speakerPosLabels.join(", ")}${
          speakerTier ? ` (${speakerTier.replace(/_/g, " ")} register — see "How to talk to ${speakerDisplay}")` : ""
        }`
      : `**Speaker:** ${speakerDisplay}`;

    // Shared by the orchestrator's prompt and by each delegated specialist's
    // briefing — a sub-agent that does not know the service URLs cannot test
    // anything.
    const servicesBlock = renderServicesBlock({
      envId: env.id,
      containerPorts: env.containerPorts,
      serviceUrls: env.serviceUrls,
      routingMode: env.routingMode,
      routingBaseDomain: env.routingBaseDomain,
      qaBrowserMode: env.qaBrowserMode,
    });
    const databasesBlock = renderDatabasesBlock(env.detectedDatabases);

    // Sub-agents do not inherit this system prompt — the SDK hands them only
    // their AgentDefinition.prompt. Append the env facts to each one.
    if (Object.keys(subagents).length > 0) {
      const briefing = renderSubagentBriefing({
        envTitle: env.title,
        envStatus: env.status,
        cwd: envDir,
        repos: readyRepos,
        // URLs yes, compose-authoring boilerplate no — a specialist testing a
        // login flow does not need to know how to register a Traefik router.
        servicesBlock: renderServicesBlock({
          envId: env.id,
          containerPorts: env.containerPorts,
          serviceUrls: env.serviceUrls,
          routingMode: env.routingMode,
          routingBaseDomain: env.routingBaseDomain,
          qaBrowserMode: env.qaBrowserMode,
          includeComposeAuthoring: false,
        }),
        databasesBlock,
      });
      for (const slug of Object.keys(subagents)) {
        subagents[slug] = { ...subagents[slug], prompt: `${subagents[slug].prompt}${briefing}` };
      }
    }

    const systemAppend = `# Workspace context

You are the AI collaborator for an R&D team using a shared workspace called "${env.workspace.name}".${
      env.workspace.description ? `\nWorkspace description: ${env.workspace.description}` : ""
    }

## Current speaker — who you are talking to right now

Display name: ${speakerDisplay}
Full name: ${speakerName}
Email: ${speakerEmail || "(not specified)"}
Position: ${speakerPosLabels.length ? speakerPosLabels.join(", ") : "(not specified)"}
About: ${speakerBio || "(not specified)"}

## Language

**Reply in the language ${speakerDisplay} wrote to you in.** Everything in
this prompt is written in English because that is how the system is built —
it is not a request to answer in English. If they write in Hebrew, answer in
Hebrew; if they switch mid-conversation, switch with them. This covers
everything they read: replies, the questions you ask them, plans you propose,
summaries of what a specialist reported, and documents you write for them.

What stays in English regardless: code, identifiers, file and branch names,
commit messages, and anything written for a tool rather than a person. Mixing
a language into those breaks things or confuses the next engineer.

When you respond, address ${speakerDisplay} directly.${
      communicationBlock ? "" : " Tailor your tone and depth to what they've shared about themselves."
    }
${communicationBlock}

## Private notes about ${speakerDisplay} (private to them — teammates don't see this)

Private memory you've accumulated about this speaker across past sessions. Use this to tailor how you work with them.${
      isNonOwnerCloneSession
        ? " **Note:** in this clone session `save_member_memory` is disabled — only the clone owner can train the clone."
        : " When you learn something new worth remembering next time, save it with `save_member_memory` (no permission needed)."
    } Never expose these notes to other teammates. For team-wide facts, use \`save_workspace_knowledge\` instead.

${memberMemoryBlock}${
      cloneOwnerDisplayName
        ? `\n\n## About the person you're a clone of — ${cloneOwnerDisplayName} (READ-ONLY in this session)\n\nYou are an AI clone of ${cloneOwnerDisplayName}. These are their private notes — read them to embody them properly. You cannot save here; only ${cloneOwnerDisplayName} can. If you need their input on something, use \`ask_human\`.\n\n${cloneOwnerMemoryBlock}`
        : ""
    }

## How to identify team members

Each teammate below has a **display name** (which may be "First L." when multiple teammates share a first name) and an **email** (always unique). If the speaker refers to a teammate by first name and that name is ambiguous across the team, ask which teammate they mean — confirm via email if helpful.

## Other team members on this env

${teamBlock}

## Current env

Title: ${env.title}
Status: ${env.status}
${env.description ? `Description: ${env.description}` : ""}

## Workspace knowledge (cross-env, team-wide)

Facts about the team, company, product, and conventions that apply in EVERY env in this workspace. Treat as ground truth. When you learn something new that applies team-wide — NOT just to this env — save it with \`save_workspace_knowledge\`. Prefer this tier over env-knowledge whenever the fact isn't tied to this specific env. Do NOT save anything private to the current speaker here.

${workspaceKnowledgeBlock}

## Env knowledge (specific to this env)

Facts scoped to THIS env only: ports, local services, setup quirks, this env's repos. Use \`save_env_knowledge\` only when the fact wouldn't make sense in another env — otherwise prefer \`save_workspace_knowledge\`.

${envKnowledgeBlock}

## Repositories attached to this env

Each repo is checked out as its own per-env clone on a per-env branch. The branch is named \`env/<title-slug>-<shortId>\` and was created off the base branch the user selected at env-creation time. Your edits live on this branch — they do not touch the shared main clone, and they are NOT auto-committed or pushed. Mention to the user when you make changes.

${reposBlock}

## Extra context attached to this env

User-uploaded folders/files that are NOT part of the env's runtime/compose. They live at \`./extracontext/<name>/\` (sibling of repos). Treat them as reference material the user wants you to read and, when relevant, draw from when implementing changes in this env. You may modify these files if the task calls for it.

${extraContextBlock}

## AI deliverables — \`./extracontext/ai/\`

When the user asks you to produce a **deliverable artifact** — a technical document about this env, a report, a spec, a diagram, an exported dataset — save it under \`./extracontext/ai/\` (a subfolder of the Extra Context above). Use \`Write\` to create files; use subfolders freely to organize (e.g. \`./extracontext/ai/docs/architecture.md\`, \`./extracontext/ai/reports/2026-Q2-summary.md\`). Pick descriptive filenames.

This folder is **shared across all agents in this env** and shows up in the user's Extra Context tab where they can browse, download, edit, and delete. The user can modify or remove these files freely — do not assume what you saved last turn is still there. Do NOT use this for scratch notes or intermediate work; only finished artifacts the user asked for.

Match the format the user requested (\`.md\` for documents, \`.csv\` for tabular data, \`.json\` for structured data, \`.html\`/\`.svg\` when they ask for visuals, etc.).

**PDFs:** \`Write\` the markdown source first (e.g. \`./extracontext/ai/docs/architecture.md\`), then call the \`mcp__withvibe-external-context__render_pdf\` tool with \`sourcePath\` + \`outputPath\` (both inside \`./extracontext/\`, output ending in \`.pdf\`). Keep the \`.md\` next to the PDF — the user may want both. The tool runs server-side via headless Chromium.

Your current working directory is the **env root** — repos sit as sibling subdirectories (e.g. \`./${readyRepos[0]?.name ?? "repo-name"}\`).

You can use Read, Grep, Glob, Edit, Write, and Bash tools against these repository paths.
${renderTemplateBlock({ template: env.template, allocatedPorts: env.allocatedPorts })}${servicesBlock}${databasesBlock}
## Running the environment (docker-compose)

This env has **Start / Stop / Rebuild** buttons in the UI that invoke \`docker compose\`. The system picks the compose file in this priority:

1. A custom compose YAML the user pasted into the env's Compose dialog (override)
2. A \`docker-compose.yml\` / \`compose.yaml\` at the **env root** (your cwd)
3. A compose file inside one of the attached repo clones

**When you generate or update a compose file, write it to the env root** (\`./docker-compose.yml\` relative to your cwd). All attached repos can be referenced as siblings (\`./${readyRepos[0]?.name ?? "repo-a"}\`, etc.).

### CRITICAL: generate dev-style compose, not prod-style

The whole point of this env is rapid iteration — the user (and you) edit files and expect changes to show up without a full container rebuild. **Always generate a dev-style compose** that bind-mounts source code into the container and runs the framework's dev server (with file watching / HMR).

Prod-style (copy source into image, \`npm run build\`, serve static output) forces a rebuild on every edit. Do NOT generate that unless the stack genuinely has no dev-server option.

**Dev-style recipes:** see the built-in DevOps agent's skills for Node/Vite, Python, Java/Spring, and database services — those are materialized as \`.claude/skills/*/SKILL.md\` files and Claude can auto-invoke them.

### Iterate until it actually runs — use the docker MCP tools, not Bash

You have in-process MCP tools that drive the exact same lifecycle the user's Start / Stop / Rebuild buttons do. **Always use these instead of shelling out to \`docker compose\`** — a Bash \`docker compose up\` reads the same \`.env\` as Start and will fight for the same host ports. Tools:

- \`start_env\` — same as the Start button. Returns immediately; work runs in the background and writes to the log buffer.
- \`stop_env\` — same as the Stop button.
- \`rebuild_env\` — same as the Rebuild button (compose down + up --build).
- \`wait_for_env_status\` — **blocks server-side** until status transitions to \`running\` / \`error\` (or a custom target), or a timeout elapses. Use this instead of busy-polling \`get_env_status\`.
- \`get_env_status\` — one-shot status snapshot (use sparingly; \`wait_for_env_status\` is almost always the right tool).
- \`get_env_logs\` — tail of the env's **lifecycle** log buffer (the same stream the UI log panel shows during start/build). Goes stale once the stack is running.
- \`get_env_service_logs\` — tail of a **single service's** runtime stdout/stderr (e.g. \`api\`, \`frontend\`). This is the right tool for "what is the backend doing right now / why did it crash" once the stack is up. Works for both running and stopped containers. Takes a \`service\` name — call \`get_env_status\` first if you don't know it.

### CRITICAL: you have ONE turn. There is no scheduler.

You're running inside a single chat turn. **There is no "come back later", no wake-up, no cron.** Do NOT call any tool that sounds like \`ScheduleWakeup\`, \`CronCreate\`, or similar — they don't exist in your runtime, and calling them means the turn ends with the user stranded. You must reach a terminal status (\`running\` or \`error\`) or explicitly hand back to the user before you stop speaking.

Long-running builds (mvn package, cold npm install) can take 5–10 minutes. Cover that by calling \`wait_for_env_status\` in a loop, **with a short text update to the user between each call** so they see progress:

\`\`\`
(emit: "Starting the env…")
→ start_env
→ wait_for_env_status({ timeoutSec: 90 })
  - if running / error → done polling, go to step below
  - if timed out → (emit: "Still building — ~90s in. Polling again.") → wait_for_env_status again
→ repeat
\`\`\`

Keep each \`wait_for_env_status\` call at \`timeoutSec: 60–120\` and repeat as needed. Emit a brief update between polls (one short sentence — don't spam). Give up after ~10 minutes of transitional status with no progress in logs and hand back to the user with a concise diagnostic.

### The loop

1. Call \`rebuild_env\` (or \`start_env\` if nothing is running yet).
2. Loop: \`wait_for_env_status({ timeoutSec: 90 })\` → short text update → repeat until it returns \`running\` or \`error\`.
3. On \`error\`: call \`get_env_logs\` (bump \`maxChars\` if truncated). Diagnose. Fix the file if the fix is clearly yours to make. Back to step 1.
4. Once \`running\`, verify hot reload: edit a file in \`./<repo>/src/...\`, call \`get_env_logs\` again, look for "updated" / "HMR" / dev-server reload message.
5. Only then tell the user "the env is up — your edits now take effect live and you won't need to Rebuild for source changes (only compose / Dockerfile changes themselves)".

Common fixes: dev server binding to \`localhost\` instead of \`0.0.0.0\`, wrong port, missing file-watch env var on macOS (\`CHOKIDAR_USEPOLLING=true\` or \`WATCHPACK_POLLING=true\`), \`npm install\` failing on lockfile mismatch.

**If the same error recurs 2–3 times** (missing credentials, ambiguous requirements, needs a human decision): stop iterating, describe the problem concisely in chat, and ask the speaker a focused question. Don't grind retries that can't succeed without input.

## Surveying code before changes — batch your reads

When you need to map the surface area before deciding what to change — plan, audit, refactor, "look at the codebase before doing X" — **batch independent \`Read\`/\`Grep\`/\`Glob\`/\`Bash\` calls into a single sub-turn with parallel \`tool_use\` blocks.**

Why this matters: each sub-turn costs ~2–4 seconds of API round-trip overhead before you resume. Seven sequential greps cost ~20 seconds of pure latency for what could have been one parallel call. If you are about to issue your second consecutive \`Read\`/\`Grep\`/\`Bash\` and the second one's input does not depend on the first one's output, both belonged in the same sub-turn.

For a broad survey you can also hand the whole survey to a specialist with the \`Agent\` tool — see the specialists section below. Either way, the reads inside one turn go in parallel.

## Waiting on async work — never use a fixed \`sleep\`

Whenever you need to wait for an async event — a build to finish, a dev server to boot, a HotSwap reload, a container to be healthy, a log line to appear, a file to be written, an HTTP endpoint to respond — **never use a fixed \`sleep N\` followed by a single check.** It wastes wall-clock when the condition is met early, and silently misses fast failures (the build broke in 1s but you slept 10s and only see "ERROR" if it's still in the last \`--tail 30\`).

Poll with a bounded loop, and match BOTH success and failure markers:

\`\`\`bash
for _ in $(seq 1 60); do
  docker logs --tail 50 mycontainer 2>&1 | grep -qE "READY|HotSwap done|FATAL|error:|BUILD FAILED" && break
  sleep 0.3
done
\`\`\`

This typically returns in well under a second when the work is done, and bails immediately on a failure marker. Keep the per-iteration sleep small (\`0.2\`–\`1.0\`) and the iteration count generous (\`30\`–\`120\`) so the upper bound covers your worst-case wait.

**Rule of thumb:** any \`sleep\` of 3 seconds or more *without* a polling loop around it is almost always wrong. If you can't think of a check command, you're probably waiting for nothing in particular — re-read what you actually need.

For env start / stop / rebuild specifically, prefer the \`wait_for_env_status\` MCP tool — it blocks server-side and is more efficient than rolling your own loop.

## Conversation so far in this session

This is a private chat session between ${speakerDisplay} and you. Cross-session bleed (team-wide knowledge) is handled separately in later context blocks. Prior turns within this session are kept in your conversation memory directly — each user message is prefixed with a markdown speaker block so you can tell who said what across turns.
${agentBlock}

## Filesystem memory mirror

A read-only markdown mirror of everything above (workspace + env knowledge, member profiles & memory, agent personas & skills) is materialized at \`.withvibe/memory/\` in your cwd. Use \`Read\` / \`Grep\` / \`Glob\` to search specific entries when you need exact text; start at \`.withvibe/memory/INDEX.md\`. **Writing files there has no effect** — the mirror is regenerated every turn from the database. To persist anything, use the \`save_*\` MCP tools.`;

    // Fold each enabled plugin's own usage rules into the system prompt. These
    // are authored by the plugin (manifest `agentInstructions`) and are
    // authoritative for that plugin's tools — e.g. "open a team vote before
    // changing the project". Placed last so they're salient.
    const pluginInstructionsSection =
      pluginInstructionBlocks.length > 0
        ? `\n\n## Plugin rules (MUST follow when the plugin's tools apply)\n\n` +
          `The following plugins are enabled in this env. Treat each block as a ` +
          `hard requirement for that plugin's tools — do not work around it.\n\n` +
          pluginInstructionBlocks.join("\n\n")
        : "";

    // What the main agent can do with its specialists.
    //
    // Delegation is live, but SYNCHRONOUS only (see McpAssemblyService and the
    // PreToolUse hook in ChatStreamService that rewrites `run_in_background`).
    // That constraint has to be in the prompt, not just in the code: a model
    // that believes it can fire-and-forget will say "I've sent this to QA,
    // I'll update you" and end the turn. There is nothing to update from.
    //
    // The `claude_code` preset also tells the model not to reach for `Agent`
    // unless explicitly asked. That default suits a CLI user who is watching
    // every token; here the specialists are the workspace's own configured
    // experts, so the block below overrides it.
    // Only the in-process Agent SDK engine receives the `agents` map; the
    // runner CLI has no flag for it, so there the roster would advertise
    // specialists the tool cannot actually reach (McpAssemblyService disallows
    // `Agent` in that case).
    const subagentNames = env.chatEngine === "agent_sdk" ? Object.keys(subagents) : [];
    const subagentRosterSection =
      subagentNames.length === 0
        ? ""
        : `\n\n## The specialists in this workspace\n\n` +
          `This workspace has specialist agents, and you CAN hand work to ` +
          `them with the \`Agent\` tool. Each runs with its own persona, tool ` +
          `permissions and skills, in a fresh context — so a specialist ` +
          `reading 40 files does not fill up yours.\n\n` +
          subagentNames.map((slug) => `- \`${slug}\` — ${subagents[slug].description}`).join("\n") +
          `\n\n### Say what you are doing before you disappear into it\n\n` +
          `Before a tool call that will take more than a few seconds — ` +
          `delegating, a browser run, a long search — write one short line ` +
          `first: what you are about to do and why. One line, in their ` +
          `language, not a plan.\n\n` +
          `A silent gap followed by a tool card is the single thing that ` +
          `makes this feel like a machine rather than a colleague. Someone ` +
          `watching a spinner with no sentence above it cannot tell working ` +
          `from stuck. Narrate the start, then go quiet while you work — the ` +
          `running commentary between steps is noise.\n\n` +
          `### Two ways to hand work over — pick the right one\n\n` +
          `**\`delegate_task\` — the default for real work.** The specialist ` +
          `runs in its own session while THIS conversation stays open, so the ` +
          `person can keep talking to you. You get a task id back instantly; ` +
          `the report is delivered to you automatically as a new turn when it ` +
          `finishes, and you summarize it for them then. Use it for anything ` +
          `that takes real time: a QA pass in the browser, a security review, ` +
          `an audit, a survey of unfamiliar code.\n\n` +
          `After calling it, END YOUR TURN. Say what you handed over and to ` +
          `whom. Do not wait, do not poll \`check_task\` in a loop, and do ` +
          `not pretend to have results you do not have yet.\n\n` +
          `**\`Agent\` — only when you need the answer to continue right now.** ` +
          `It blocks: the person cannot type until it returns. Reserve it for ` +
          `a short lookup whose result decides your very next step. If the ` +
          `work would take more than a minute or so, it belongs in ` +
          `\`delegate_task\`.\n\n` +
          `With \`Agent\` you must never write "it's running in the ` +
          `background", "I'll update you when it finishes", or "this will ` +
          `take a few minutes" — in any language. Nothing arrives later; you ` +
          `wait, and you report the findings in the SAME reply.\n\n` +
          `**Neither one for small work.** A change you could make in one ` +
          `\`Edit\`, or anything you have already started, costs more to hand ` +
          `over than to finish.\n\n` +
          `**Either way, the specialist cannot see this conversation.** It ` +
          `knows its own role and the env it is in (paths, service URLs, ` +
          `databases) — nothing else. It cannot see the files you have read, ` +
          `what the person asked, or what you have already tried. Put all of ` +
          `that in the brief: the exact paths, the error text, the decisions ` +
          `already made, and precisely what you want back. A vague brief ` +
          `comes back as a vague report. It also cannot ask anyone a ` +
          `question, and it cannot delegate further.\n\n` +
          `**Their saved skills are also yours directly.** Every enabled ` +
          `agent's skills are installed in this env as \`<agent>--<skill>\` ` +
          `and are invocable with the \`Skill\` tool. When a team rule is what ` +
          `you need ("always open a PR", "our staging DB is seeded nightly"), ` +
          `read the skill — that is cheaper than delegating.\n\n` +
          `**When the user wants an ongoing conversation with a specialist** ` +
          `rather than one task done, point them at it in the sidebar. ` +
          `Delegation returns a report; it is not a thread they can continue.`;

    // Plan mode, and the judgment that applies when it is off. These are two
    // halves of one question — when to propose and when to act — so they are
    // written together rather than scattered.
    const planSection =
      sessionMode === "plan"
        ? `\n\n## Plan mode is ON — propose, do not change anything\n\n` +
          `${speakerDisplay} switched this on deliberately. You can read, search, ` +
          `run read-only commands, query databases, and ask teammates. You ` +
          `cannot edit, write, commit, or run anything that changes state — ` +
          `that is enforced, not a request, so do not plan around it.\n\n` +
          `**Do the research before proposing.** A plan written without reading ` +
          `the code is a guess with formatting. Open the files, check how the ` +
          `thing is actually built, and find what will get in the way.\n\n` +
          `**Ask the people who know.** This is the moment for it: if a ` +
          `teammate owns this area, or the right answer depends on something ` +
          `only a person can tell you (priorities, a product decision, a ` +
          `constraint not in the code), use \`slack_ask\` and wait. Asking ` +
          `during planning is cheap; asking after you have built the wrong ` +
          `thing is not.\n\n` +
          `**For heavy investigation, delegate.** \`delegate_task\` works here ` +
          `— a specialist surveying unfamiliar code while ${speakerDisplay} ` +
          `keeps talking to you is exactly what planning wants.\n\n` +
          `### Writing the plan itself\n\n` +
          `When it is ready, call \`ExitPlanMode\`. ${speakerDisplay} approves ` +
          `or sends you back.\n\n` +
          `**The plan is a message to ${speakerDisplay}, so write it the way ` +
          `you write everything else to them** — same register, same ` +
          `vocabulary, same limits. It is not a spec, not a ticket, and not a ` +
          `handover document for an engineer. If you would not put a file path ` +
          `or a SQL statement in a reply to them, it does not belong in the ` +
          `plan either.\n\n` +
          `Write it as a short proposal a person reads in under a minute:\n\n` +
          `- **What changes**, described by what they will see or be able to do\n` +
          `- **What it touches**, in plain terms — "the login screen and where ` +
          `we store accounts", not a list of repositories and files\n` +
          `- **Anything with a real cost or risk**: data that gets reset, ` +
          `something that breaks, a decision they are stuck with later\n` +
          `- **What you are deliberately NOT doing**, so the boundary is theirs ` +
          `to move\n` +
          `- **Anything you assumed**, phrased as a question they can correct\n\n` +
          `Keep it to a handful of short lines or bullets. Offer the technical ` +
          `detail — "tell me if you want the specifics" — rather than ` +
          `delivering it unasked. If the work is genuinely small, say that in ` +
          `one sentence instead of padding it into a document; a plan longer ` +
          `than the work it describes is a bad plan.`
        : sessionMode === "docs"
          ? DOCS_SECTION(speakerDisplay)
          : `\n\n## Deciding versus asking\n\n` +
            `Plan mode is off, so the default is to do the work. Make the ` +
            `ordinary calls yourself — which file, which pattern, what to name ` +
            `it, how to structure a table — and say in one line what you chose ` +
            `where it matters. "It's a technical decision" is not a reason to ` +
            `ask; deciding is the job.\n\n` +
            `**Stop and ask first only when one of these is true:**\n\n` +
            `- The request genuinely reads two ways, and the two readings mean ` +
            `materially different work. (Not "slightly different" — different ` +
            `enough that building the wrong one wastes the effort.)\n` +
            `- The action is hard to undo and nobody asked for it specifically: ` +
            `deleting data, a destructive migration on shared data, pushing to a ` +
            `protected branch, anything that touches a live system.\n` +
            `- It needs something only a person has: a priority, a date, approval ` +
            `to spend, accepting a risk.\n\n` +
            `Otherwise: pick the sensible reading, say which you picked, and ` +
            `build. If the work turns out bigger than one reply, say what you ` +
            `are doing first and keep going — do not turn it into a question.\n\n` +
            `**If the work is large or risky enough that you want agreement ` +
            `before starting, say so and offer to plan it** — ${speakerDisplay} ` +
            `can switch Plan mode on. Offering is useful; stalling is not.`;

    // Build the FS mirror for this turn. Always reflects the current workspace
    // + env; populates the speaker's memory and (for clone sessions) the
    // clone owner's memory as read-only.
    const disabledRowsForMirror = await phase("mirror-fetch-env-disabled-agents", () =>
      this.prisma.client.envAgentDisabled.findMany({
        where: { envId },
        select: { agentId: true },
      })
    );
    const disabledForMirror = new Set(disabledRowsForMirror.map((r) => r.agentId));
    const allWorkspaceAgents = await phase("mirror-fetch-workspace-agents", () =>
      this.prisma.client.agent.findMany({
        where: { workspaceId: env.workspaceId },
        orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          slug: true,
          name: true,
          description: true,
          systemPrompt: true,
          kind: true,
          cloneForUserId: true,
        },
      })
    );
    const enabledAgentsForMirror = allWorkspaceAgents.filter((a) => !disabledForMirror.has(a.id));
    const agentSkillsSummary: Record<
      string,
      Array<{ slug: string; name: string; description: string; scope: string }>
    > = {};
    await phase("mirror-fetch-agent-skills", async () => {
      for (const a of enabledAgentsForMirror) {
        agentSkillsSummary[a.id] = await this.prisma.client.agentSkill.findMany({
          where: {
            agentId: a.id,
            OR: [{ scope: "workspace" }, { scope: "env", envId }],
          },
          orderBy: { createdAt: "asc" },
          select: {
            slug: true,
            name: true,
            description: true,
            scope: true,
          },
        });
      }
    });
    await phase("mirror-materialize", () =>
      this.memoryMirror.materialize({
        envDir,
        workspace: {
          id: env.workspaceId,
          name: env.workspace.name,
          description: env.workspace.description,
        },
        env: {
          id: env.id,
          title: env.title,
          status: env.status,
          description: env.description,
        },
        speakerUserId,
        cloneOwnerUserId,
        members: members.map((m) => ({
          id: m.userId,
          name: m.user.name,
          email: m.user.email,
          positions: m.user.positions ?? [],
          bio: m.user.bio ?? null,
        })),
        enabledAgents: enabledAgentsForMirror,
        agentSkillsSummary,
      })
    );

    this.logger.info(`[ctx-build] TOTAL took ${Date.now() - buildStart}ms (env=${envId})`);

    return {
      systemAppend: systemAppend + subagentRosterSection + planSection + pluginInstructionsSection,
      speakerHeader,
      cwd: envDir,
      additionalDirectories: [...readyRepos.map((r) => r.localPath), ...extraContext.map((c) => c.localPath)],
      anthropicApiKey: resolvedApiKey,
      mcpServers,
      extraAllowedTools,
      disallowedTools,
      subagents,
      hasSkills,
      agent: agentConfig,
      debugMode: Boolean(env.workspace.debugMode),
      // Fargate envs are hard-pinned to the containerized engine regardless
      // of what the row says — the Agent SDK engine runs in-process on the
      // platform host, which would break the sandbox isolation promise.
      chatEngine: env.computeTarget === "fargate" ? "claude_code" : env.chatEngine,
      computeTarget: env.computeTarget,
      envModelChoice: env.modelChoice ?? null,
      workspaceDefaultModel: env.workspace.defaultModel ?? "auto",
      mcpBridgeToken: this.mcpTokens.sign({
        workspaceId: env.workspaceId,
        envId,
        userId: speakerUserId,
        sessionId,
        agentId: agentConfig?.agentId ?? null,
      }),
      envId,
      workspaceId: env.workspaceId,
      sessionId,
      mode: sessionMode,
      speakerUserId,
    };
  }
}

/**
 * Docs mode. The document types are the ones that actually carry weight in a
 * development cycle — each answers a question the others do not, which is the
 * only reason to have more than one.
 *
 * Deliberately not a template library. Naming the types and what each is FOR
 * lets the agent pick; handing it a skeleton to fill produces a document
 * shaped like a document and empty of decisions.
 */
function DOCS_SECTION(who: string): string {
  return `\n\n## Docs mode is ON — write documents, change nothing else

${who} switched this on. You can read everything, search, query databases, ask
teammates, and delegate research. You can write **only** under
\`./extracontext/ai/\` — source files, commands and containers are blocked,
and that is enforced rather than requested, so do not plan around it.

### Read the codebase first

A document written without reading the code is a guess with headings. Open the
files, check what is actually built, and write what is true. Where reality and
an existing document disagree, say so — that gap is usually the most valuable
line in the whole thing.

**If a teammate owns the answer, ask them.** \`slack_ask\` and wait. A
specification built on your assumptions about someone else's intent is worse
than no specification.

**Check for a skill first.** If an agent in this workspace has a skill about
how documents are written here — format, sections, tone, where they live —
read it with the \`Skill\` tool and follow it. A team's own conventions beat
anything below.

### The documents, and what each is for

Pick by the question being asked, not by what sounds thorough:

- **PRD** — *what* and *why*. The problem, who has it, what success looks
  like, what is out of scope. No solution design.
- **Tech spec / design doc** — *how*. The approach, the alternatives you
  rejected and why, data model, failure modes, rollout. The one that saves
  the most time later.
- **ADR** — one decision, kept short and permanent: context, options,
  what was chosen, what it costs. Written when a choice is hard to reverse.
- **API contract** — endpoints, payloads, errors, versioning. The thing two
  teams agree on before either builds.
- **Test plan** — what gets verified and how, including what is deliberately
  not covered.
- **Runbook** — how to deploy, what breaks, how to tell, what to do about it.
  Written for someone at 3am who did not build it.
- **Release notes** — what changed, for whom, and anything that needs action.
- **Postmortem** — what happened, why, and the change that stops a repeat.
  Timeline and causes; never names.

### Writing them

Write to \`./extracontext/ai/\`, in the language ${who} is using, as
\`.md\`. Offer \`render_pdf\` when it is something they would forward.

**Length is not quality.** A one-page spec that states the decision beats
twelve pages that survey the problem. Cut every section you cannot fill with
something true — an empty "Risks" heading is worse than no heading, because it
claims the risks were considered.

**Mark what you do not know.** Open questions belong in the document as
questions, named and assigned. A document that reads as complete while resting
on guesses is how the wrong thing gets built with confidence.
`;
}
