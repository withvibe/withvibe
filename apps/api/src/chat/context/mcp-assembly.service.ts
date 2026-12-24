import { forwardRef, Inject, Injectable } from "@nestjs/common";
import type {
  AgentDefinition,
  McpHttpServerConfig,
  McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import type { ChatEngine, QaBrowserMode } from "@withvibe/db";
import { DelegatedTaskService } from "../delegated-task.service";
import { WorkflowService } from "../workflow.service";
import { PrismaService } from "../../prisma/prisma.service";
import { AgentChatService } from "../../agents/agent-chat.service";
import { EnvKnowledgeService } from "../env-knowledge.service";
import { WorkspaceKnowledgeService } from "../workspace-knowledge.service";
import { MemberMemoryService } from "../member-memory.service";
import { HumanQuestionService } from "../human-question.service";
import { DockerMcpService } from "../../docker/docker-mcp.service";
import { DbQueryService } from "../../docker/db-query.service";
import { ExternalContextMcpService } from "../external-context-mcp.service";
import { PlaywrightMcpService } from "../../docker/playwright-mcp.service";
import { BrowserSidecarService } from "../../docker/browser-sidecar.service";
import { McpTokenService } from "../../mcp-bridge/mcp-token.service";
import { PluginMcpBridgeService } from "../../plugins/plugin-mcp-bridge.service";
import { SlackMcpService } from "../../slack/slack-mcp.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

/** Timing wrapper shared with ChatContextService.build() so every phase logs as `[ctx-build] <label> took Xms (env=...)`. */
export type PhaseFn = <T>(label: string, fn: () => Promise<T>) => Promise<T>;

/** The slice of a workspace-member row the context collaborators actually read. */
export type ContextMember = {
  userId: string;
  user: { name: string | null; email: string };
};

const TOGGLE_TO_SDK_TOOL: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Write",
  webFetch: "WebFetch",
  webSearch: "WebSearch",
  grep: "Grep",
  glob: "Glob",
};

function disallowedToolsFromToggles(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const toggles = raw as Record<string, unknown>;
  const out: string[] = [];
  for (const [key, sdkName] of Object.entries(TOGGLE_TO_SDK_TOOL)) {
    if (toggles[key] === false) out.push(sdkName);
  }
  return out;
}

export type McpAssemblyInput = {
  /** The fetched env row (with its workspace) — only the fields read here are required. */
  env: {
    workspaceId: string;
    qaBrowserMode: QaBrowserMode;
    /** Delegation is Agent-SDK-only — the runner CLI never receives `agents`. */
    chatEngine: ChatEngine;
    workspace: { slackBotToken: string | null; slackAppToken: string | null };
  };
  envId: string;
  envDir: string;
  sessionId: string | null;
  speakerUserId: string;
  members: ContextMember[];
  speakerName: string;
  displayNameFor: (userId: string, name: string | null, email: string) => string;
  phase: PhaseFn;
};

export type McpAssembly = {
  mcpServers: Record<string, McpSdkServerConfigWithInstance | McpHttpServerConfig>;
  extraAllowedTools: string[];
  disallowedTools: string[];
  /** Sub-agents available to the orchestrator (main chat without a bound agent). */
  subagents: Record<string, AgentDefinition>;
  /** Per-plugin usage rules folded into the system prompt by the caller. */
  pluginInstructionBlocks: string[];
  cloneOwnerUserId: string | null;
  isNonOwnerCloneSession: boolean;
  agentBlock: string;
  agentConfig: { agentId: string } | null;
  /** True iff we materialized skills into .claude/skills for any agent this turn. */
  hasSkills: boolean;
};

@Injectable()
export class McpAssemblyService {
  constructor(
    @InjectPinoLogger(McpAssemblyService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly agentChat: AgentChatService,
    private readonly envKnowledge: EnvKnowledgeService,
    private readonly workspaceKnowledge: WorkspaceKnowledgeService,
    private readonly memberMemory: MemberMemoryService,
    private readonly humanQuestion: HumanQuestionService,
    private readonly dockerMcp: DockerMcpService,
    private readonly dbQuery: DbQueryService,
    private readonly externalContextMcp: ExternalContextMcpService,
    private readonly playwrightMcp: PlaywrightMcpService,
    private readonly browserSidecar: BrowserSidecarService,
    private readonly mcpTokens: McpTokenService,
    private readonly slackMcp: SlackMcpService,
    private readonly pluginMcp: PluginMcpBridgeService,
    @Inject(forwardRef(() => DelegatedTaskService))
    private readonly delegatedTasks: DelegatedTaskService,
    @Inject(forwardRef(() => WorkflowService))
    private readonly workflows: WorkflowService
  ) {}

  async assemble(input: McpAssemblyInput): Promise<McpAssembly> {
    const { env, envId, envDir, sessionId, speakerUserId, members, speakerName, displayNameFor, phase } = input;

    // Always-on MCP servers: workspace-knowledge + env-knowledge + docker.
    // member-memory and agent-skill are attached conditionally below —
    // non-owner clone sessions get neither (consumers don't train clones).
    const mcpServers: McpAssembly["mcpServers"] = {
      "withvibe-workspace": this.workspaceKnowledge.createMcpServer(env.workspaceId),
      "withvibe-env": this.envKnowledge.createMcpServer(envId),
      "withvibe-docker": this.dockerMcp.createMcpServer(envId),
      "withvibe-db": this.dbQuery.createMcpServer(envId),
      "withvibe-external-context": this.externalContextMcp.createMcpServer(env.workspaceId, envId),
    };
    const extraAllowedTools: string[] = [
      "mcp__withvibe-workspace__save_workspace_knowledge",
      "mcp__withvibe-env__save_env_knowledge",
      "mcp__withvibe-docker__start_env",
      "mcp__withvibe-docker__stop_env",
      "mcp__withvibe-docker__rebuild_env",
      "mcp__withvibe-docker__get_env_status",
      "mcp__withvibe-docker__wait_for_env_status",
      "mcp__withvibe-docker__get_env_logs",
      "mcp__withvibe-docker__get_env_service_logs",
      "mcp__withvibe-db__list_env_databases",
      "mcp__withvibe-db__query_env_database",
      "mcp__withvibe-external-context__render_pdf",
    ];
    // Per-plugin usage rules (manifest `agentInstructions`) collected during
    // plugin MCP discovery and folded into the system prompt below, so the
    // agent knows when/how to use each enabled plugin's tools.
    const pluginInstructionBlocks: string[] = [];

    // Slack: attach only when the workspace has a bot token connected. Keeping
    // the tool absent (vs. surfacing a "not connected" error) means the agent
    // doesn't waste a turn calling a tool that will always fail.
    //
    // The two-way `slack_ask` tool is exposed only when the app-level token is
    // ALSO connected (Phase 3 needs Socket Mode to receive replies) AND
    // there's a bound chat session the reply can route back to. Without both,
    // the agent would post a question with no path back to deliver the
    // answer.
    if (env.workspace.slackBotToken) {
      const slackAsksEnabled = !!env.workspace.slackAppToken && !!sessionId;
      mcpServers["withvibe-slack"] = this.slackMcp.createMcpServer({
        workspaceId: env.workspaceId,
        envId,
        sessionId,
        asksEnabled: slackAsksEnabled,
      });
      extraAllowedTools.push("mcp__withvibe-slack__slack_notify");
      if (slackAsksEnabled) {
        extraAllowedTools.push(
          "mcp__withvibe-slack__slack_ask",
          "mcp__withvibe-slack__slack_continue_thread",
          "mcp__withvibe-slack__slack_conclude"
        );
      }
    }

    // Agent persona + skill materialization + MCP server for save_skill.
    let agentBlock = "";
    let agentConfig: McpAssembly["agentConfig"] = null;
    // Blanket-block scheduling-style tools. The claude_code preset surfaces a
    // few tools (ScheduleWakeup, CronCreate, etc.) that only work in an
    // interactive Claude Code CLI with a runtime scheduler; our backend
    // invokes query() per-turn so those calls end the turn silently and
    // strand the user. Everything must happen within one turn — the
    // docker-mcp wait_for_env_status tool covers long-running work.
    const disallowedTools: string[] = [
      "ScheduleWakeup",
      "CronCreate",
      "CronDelete",
      "CronList",
      "Monitor",
      "TaskOutput",
      "TaskStop",
      // Continues a previously-spawned BACKGROUND agent. Delegation here is
      // synchronous and the specialist is gone by the time the tool could be
      // called, so this only ever offers the model a fiction to act on — and
      // it takes it: observed telling the user "the run got stuck, I've
      // restarted it" about work that had already finished, then admitting
      // nothing was running when pressed.
      "SendMessage",
      "RemoteTrigger",
      "PushNotification",
    ];
    const subagents: Record<string, AgentDefinition> = {};
    let hasSkills = false;
    // Clone context tracking — used to:
    //   1) gate save_skill + save_member_memory for non-owner clone sessions
    //   2) render the clone owner's memory block
    //   3) tell the FS mirror to include the owner's memory dir
    let cloneOwnerUserId: string | null = null;
    let isNonOwnerCloneSession = false;
    if (sessionId) {
      const session = await phase("fetch-session-agent", () =>
        this.prisma.client.chatSession.findUnique({
          where: { id: sessionId },
          select: {
            agentId: true,
            agent: {
              select: {
                id: true,
                slug: true,
                name: true,
                description: true,
                systemPrompt: true,
                toolToggles: true,
                kind: true,
                cloneForUserId: true,
                cloneForUser: {
                  select: { id: true, name: true, email: true },
                },
              },
            },
          },
        })
      );
      if (session?.agent) {
        const isClone = session.agent.kind === "member_clone" && !!session.agent.cloneForUserId;
        cloneOwnerUserId = isClone ? session.agent.cloneForUserId : null;
        isNonOwnerCloneSession = isClone && session.agent.cloneForUserId !== speakerUserId;

        for (const sdkName of disallowedToolsFromToggles(session.agent.toolToggles)) {
          disallowedTools.push(sdkName);
        }
        const skills = await phase("load-agent-skills", () =>
          this.agentChat.loadApplicableSkills(session.agent!.id, envId)
        );
        await phase("materialize-agent-skills", () => this.agentChat.materializeSkills(envDir, skills));
        if (skills.length > 0) hasSkills = true;
        // Render skills inline so they're part of the agent's active persona,
        // not just lazy-invocable via the Skill tool. Short-content skills
        // get their full body; longer ones show description + a pointer.
        const skillsBlock =
          skills.length === 0
            ? ""
            : `\n\n## Your saved rules & skills\n\nApply these **only when they're actually relevant to what the user is asking**. Do NOT dump them unprompted — if the user says "hi", just greet them. If the user asks a question the rule genuinely applies to, then follow it. Use judgment.\n\n${skills
                .map((s) => {
                  const whenLine = `_When: ${s.description}_`;
                  const body =
                    s.content.length <= 600
                      ? s.content
                      : `${s.content.slice(0, 600).trimEnd()}…\n\n(Full body available via the Skill tool: \`${s.slug}\`.)`;
                  return `### ${s.name}\n${whenLine}\n\n${body}`;
                })
                .join("\n\n")}\n`;
        agentBlock = `\n\n# Agent persona — ${session.agent.name}\n\n${session.agent.systemPrompt}${skillsBlock}\n`;

        // save_skill is only available to the clone's OWNER (or any regular
        // agent session). Non-owner clone sessions are consumption-only for
        // clone state.
        if (!isNonOwnerCloneSession) {
          mcpServers["withvibe-agent"] = this.agentChat.createAgentMcpServer({
            agentId: session.agent.id,
            envId,
            envDir,
          });
          extraAllowedTools.push("Skill", "mcp__withvibe-agent__save_skill");
        }

        if (session.agent.slug === "qa" && env.qaBrowserMode !== "user_browser") {
          // The QA agent browses on almost every session, so pre-warm the
          // sidecar while the rest of the context is being assembled. Every
          // other session boots it lazily on first tool call instead, so an
          // ordinary chat never pays for a container it won't use.
          await phase("ensure-qa-browser", async () => {
            const result = await this.browserSidecar.start(envId);
            if (!result.ok) {
              this.logger.warn(`QA sidecar not started for env ${envId}: ${result.error}`);
            }
          });
        }

        // ask_human target: clone owner for clones, current speaker otherwise.
        const askedOfUserId = isClone ? session.agent.cloneForUserId! : speakerUserId;
        const askedOfMember = members.find((m) => m.userId === askedOfUserId);
        const askedOfDisplayName = isClone
          ? session.agent.cloneForUser?.name || session.agent.cloneForUser?.email || "the clone owner"
          : askedOfMember
            ? displayNameFor(askedOfMember.userId, askedOfMember.user.name, askedOfMember.user.email)
            : speakerName;
        mcpServers["withvibe-human"] = this.humanQuestion.createMcpServer({
          agentId: session.agent.id,
          workspaceId: env.workspaceId,
          askedOfUserId,
          askerUserId: speakerUserId,
          sessionId,
          envId,
          targetDisplayName: askedOfDisplayName,
        });
        extraAllowedTools.push("mcp__withvibe-human__ask_human");

        agentConfig = { agentId: session.agent.id };
      }
    }

    // Browser tools go to EVERY session, including the orchestrator (the main
    // chat, which has no bound agent). This used to live inside the
    // `session.agent` branch, which was harmless while the main chat opened on
    // the DevOps agent — but the main chat now always opens on the
    // orchestrator, and that silently left the one session most users actually
    // type into with no browser tools at all. The agent's only symptom is
    // truthfully reporting it cannot browse, which reads as a broken QA
    // browser rather than a missing tool registration.
    //
    // The MCP server picks its transport at tool-call time from
    // env.qaBrowserMode:
    //   - "sidecar": CDP to the Docker QA browser sidecar, booted lazily on
    //     first call (the QA agent pre-warms it above).
    //   - "user_browser": dispatched to the speaker's paired Chrome extension;
    //     if they haven't paired, the first call surfaces a clear error.
    mcpServers["withvibe-browser"] = this.playwrightMcp.createMcpServer({
      envId,
      userId: speakerUserId,
    });
    extraAllowedTools.push(...this.playwrightMcp.allowedToolNames());

    // Attach member-memory MCP (save_member_memory → current speaker)
    // UNLESS this is a non-owner clone session. Non-owners are consumers;
    // writing personal memory while chatting with someone else's clone feels
    // scope-confused, and we want clones trainable only by their owner.
    if (!isNonOwnerCloneSession) {
      mcpServers["withvibe-member"] = this.memberMemory.createMcpServer(speakerUserId, env.workspaceId);
      extraAllowedTools.push("mcp__withvibe-member__save_member_memory");
    }

    // Plugin MCP — any enabled plugin with mcp.enabled=true whose scoped
    // instance is running for this chat context. The SDK's HTTP MCP config
    // makes the api forward JSON-RPC into the plugin container via the
    // bridge route /api/mcp/plugin_<id>. Tools surface to the agent as
    // mcp__plugin_<id>__<tool> after the SDK's standard prefixing.
    try {
      const pluginServers = await phase("plugin-mcp-discovery", () =>
        this.pluginMcp.listMcpServersForContext({
          workspaceId: env.workspaceId,
          envId,
        })
      );
      if (pluginServers.length > 0) {
        const pluginBridgeToken = this.mcpTokens.sign({
          workspaceId: env.workspaceId,
          envId,
          userId: speakerUserId,
          sessionId,
          agentId: agentConfig?.agentId ?? null,
        });
        const apiBase = process.env.API_SELF_MCP_BASE_URL || `http://localhost:${process.env.API_PORT || 4000}/api/mcp`;
        for (const ps of pluginServers) {
          mcpServers[ps.serverName] = {
            type: "http",
            url: `${apiBase}/${ps.serverName}`,
            headers: {
              Authorization: `Bearer ${pluginBridgeToken}`,
            },
          };
          // Allow the tools without a per-tool name list — we don't know
          // them ahead of time (plugin owns the tool catalog).
          extraAllowedTools.push(`mcp__${ps.serverName}`);
          // Surface the plugin's own usage rules to the agent. Without this the
          // agent sees the MCP tools but not WHEN it must use them (e.g. "open a
          // team vote before changing the project"), so it skips them.
          if (ps.agentInstructions?.trim()) {
            pluginInstructionBlocks.push(
              `### ${ps.name} (tools: \`mcp__${ps.serverName}__*\`)\n${ps.agentInstructions.trim()}`
            );
          }
        }
        this.logger.info(
          `[chat-context] attached ${pluginServers.length} plugin MCP server(s) for env=${envId}: ${pluginServers.map((p) => p.serverName).join(", ")}`
        );
      }
    } catch (err) {
      this.logger.warn(
        `[chat-context] plugin MCP discovery failed (env=${envId}): ${err instanceof Error ? err.message : String(err)}`
      );
    }

    // Orchestrator mode (no agent binding): expose workspace agents as
    // sub-agents via the SDK's Agent tool. Each sub-agent gets its own
    // persona + tool restrictions + skills (dir-prefixed to avoid collisions).
    if (!agentConfig) {
      // Async delegation, orchestrator-only. A specialist session must not
      // delegate further: the hand-back lands in the session that asked, and
      // a chain of those would deliver a report to an agent nobody is
      // waiting on. Needs a sessionId because the task has to know where to
      // report back to.
      if (sessionId) {
        mcpServers["withvibe-tasks"] = this.delegatedTasks.createMcpServer({
          envId,
          workspaceId: env.workspaceId,
          userId: speakerUserId,
          sessionId,
        });
        extraAllowedTools.push("mcp__withvibe-tasks__delegate_task", "mcp__withvibe-tasks__check_task");

        // Workflows run as a chain of those same task sessions, so they share
        // the orchestrator-only rule: a step must not start a workflow.
        mcpServers["withvibe-workflows"] = this.workflows.createMcpServer({
          envId,
          workspaceId: env.workspaceId,
          userId: speakerUserId,
          sessionId,
        });
        extraAllowedTools.push("mcp__withvibe-workflows__run_workflow", "mcp__withvibe-workflows__list_workflows");
      }

      const disabledRows = await phase("fetch-env-disabled-agents", () =>
        this.prisma.client.envAgentDisabled.findMany({
          where: { envId },
          select: { agentId: true },
        })
      );
      const disabledSet = new Set(disabledRows.map((r) => r.agentId));
      const candidates = await phase("fetch-workspace-agents", () =>
        this.prisma.client.agent.findMany({
          where: { workspaceId: env.workspaceId },
          orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
          select: {
            id: true,
            slug: true,
            description: true,
            systemPrompt: true,
            toolToggles: true,
          },
        })
      );
      const enabled = candidates.filter((a) => !disabledSet.has(a.id));

      if (enabled.length > 0) {
        const perAgent = await phase("load-subagent-skills", () =>
          Promise.all(
            enabled.map(async (a) => ({
              agentSlug: a.slug,
              skills: await this.agentChat.loadApplicableSkills(a.id, envId),
            }))
          )
        );
        const skillMap = await phase("materialize-subagent-skills", () =>
          this.agentChat.materializeSkillsForManyAgents(envDir, perAgent)
        );
        const totalSkills = Object.values(skillMap).reduce((acc, arr) => acc + arr.length, 0);
        if (totalSkills > 0) hasSkills = true;

        for (const a of enabled) {
          const disallowed = disallowedToolsFromToggles(a.toolToggles);
          subagents[a.slug] = {
            description: a.description,
            prompt: a.systemPrompt,
            ...(disallowed.length > 0 && { disallowedTools: disallowed }),
            skills: skillMap[a.slug] ?? [],
          };
        }

        // Delegation is ON, but SYNCHRONOUS only.
        //
        // The `Agent` tool can also start a sub-agent in the BACKGROUND and
        // hand back a task id. That half does not work here and is blocked in
        // two places: `TaskOutput` / `TaskStop` are disallowed above (there is
        // no scheduler to resume into — one `query()` per turn), and a
        // PreToolUse hook in ChatStreamService rewrites `run_in_background`
        // to false before the tool runs. The hook is the load-bearing one:
        // `canUseTool` is never consulted for `Agent` under
        // `bypassPermissions`, verified in production.
        //
        // What is left is the part that does work: the main agent hands a
        // scoped task to a specialist, that specialist runs with its own
        // persona, tools and skills in an isolated context, and only its final
        // report comes back. The user waits — that is the cost, and it is
        // honest, unlike a hand-off that silently never returns.
        //
        // The runner-CLI engine is the exception: it is launched with
        // `--disallowedTools` but never with the `agents` map (there is no
        // such CLI flag), so there every slug in the roster would resolve to
        // nothing. Better no delegation than delegation to an agent that does
        // not exist on that side.
        if (env.chatEngine !== "agent_sdk") disallowedTools.push("Agent", "Task");
      }
    }

    return {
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
    };
  }
}
