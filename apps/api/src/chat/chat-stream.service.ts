import { Injectable } from "@nestjs/common";
import { mkdir } from "fs/promises";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { query, type CanUseTool, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ChatContext } from "./chat-context.service";
import { ClaudeCodeEngineService } from "./claude-code-engine.service";
import { ModelRouterService } from "./model-router.service";
import type { ConcreteModelId } from "./models";
import { PendingQuestionsService, type PendingQuestion } from "./pending-questions.service";
import { SideChannel, merge } from "./side-channel";
import { PrismaService } from "../prisma/prisma.service";
import { EnvComputeService } from "../compute/env-compute.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

/**
 * Maps an Anthropic SDK failure (assistant `error` code or an HTTP
 * api_error_status on a result) to a clear, user-facing message. The most
 * common case in practice is a missing/invalid Anthropic API key, which the
 * SDK reports as `authentication_failed` or HTTP 401 — without this the turn
 * ends silently with no text and the user has no idea why.
 */
export function friendlyAuthError(code?: string | null, httpStatus?: number | null): string {
  if (code === "authentication_failed" || httpStatus === 401 || httpStatus === 403) {
    return "Anthropic rejected the request — the API key is missing, invalid, or unauthorized. Add or fix the key in workspace Settings → Integrations (or set ANTHROPIC_API_KEY on the server).";
  }
  if (code === "billing_error") {
    return "Anthropic billing error — your account has no available credit or the plan doesn't allow this request. Check your Anthropic Console billing.";
  }
  if (code === "rate_limit" || httpStatus === 429) {
    return "Anthropic rate limit reached — please wait a moment and try again.";
  }
  if (code) return `AI request failed (${code}).`;
  if (httpStatus) return `AI request failed (HTTP ${httpStatus}).`;
  return "AI request failed.";
}

/** Min gap between env activity touches while a turn streams. */
const ACTIVITY_TOUCH_INTERVAL_MS = 60_000;

/**
 * Reasoning effort for a chat turn, applied to both engines.
 *
 * The SDK's default is `high`, which pairs with adaptive thinking to reason
 * deeply before answering. That is the right default for a coding agent run
 * from a terminal and the wrong one for a chat someone is sitting in front
 * of: in production this showed up as a 4.5s median and a 43s worst case
 * before the first text token, nearly all of it tool work preceding any
 * output. `medium` keeps adaptive thinking but shortens that runway.
 *
 * A single constant rather than a per-env setting on purpose — there is no
 * evidence yet that different envs want different depth, and the knob that
 * would actually earn its place is per-request (raise it for hard asks),
 * which belongs with ModelRouterService when it learns to make that call.
 */
export const CHAT_EFFORT = "medium" as const;

/**
 * Ceilings on sub-agent delegation.
 *
 * Delegation is synchronous here, so every sub-agent the model starts is time
 * the user spends watching a spinner — and a sub-agent can start sub-agents of
 * its own. Depth 1 means specialists do their own work instead of re-delegating
 * it; the concurrency cap bounds how much runs at once.
 *
 * Operator-overridable: anything already set in the process env wins, so an
 * install can loosen or tighten this without a rebuild.
 */
/**
 * One log line describing what a sub-agent just did. Returns "" for messages
 * with nothing worth recording (stream deltas, bare system events) so the log
 * does not fill with noise while a specialist works.
 */
function describeSubagentMessage(msg: unknown): string {
  const m = msg as {
    type?: string;
    message?: { content?: unknown };
  };
  if (m.type === "stream_event") return "";
  const content = m.message?.content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; name?: string; text?: string; is_error?: boolean };
    if (b.type === "tool_use") parts.push(`tool=${b.name}`);
    else if (b.type === "tool_result") parts.push(b.is_error ? "tool_result=ERROR" : "tool_result=ok");
    else if (b.type === "text" && b.text?.trim()) parts.push(`text="${b.text.trim().slice(0, 400)}"`);
  }
  return parts.join(" | ");
}

/**
 * Tools that change something, and so are refused while plan mode is on.
 *
 * A deny-list rather than an allow-list because plugins contribute tools at
 * runtime and an allow-list would silently break every one of them. The cost
 * is that a newly added mutating tool has to be remembered here — hence the
 * suffix matching on MCP names, which catches a server's whole family.
 *
 * `Bash` is denied outright. There is no reliable way to tell `git log` from
 * `git push` by inspecting a command string, and a plan mode that can be
 * talked out of itself with a shell pipe is not a mode.
 */
function isStateChangingTool(toolName: string): boolean {
  const BARE = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "BashOutput", "KillShell"]);
  if (BARE.has(toolName)) return true;
  // MCP tools: `mcp__<server>__<tool>`. Match on the tool half.
  const mcp = toolName.match(/^mcp__[^_]+(?:-[^_]+)*__(.+)$/);
  const bare = mcp?.[1];
  if (!bare) return false;
  return (
    bare === "start_env" ||
    bare === "stop_env" ||
    bare === "rebuild_env" ||
    // Nothing distinguishes SELECT from DELETE at this layer.
    bare === "query_env_database" ||
    bare === "render_pdf" ||
    bare.startsWith("save_")
  );
}

/**
 * Docs mode: the agent writes documents and touches nothing else.
 *
 * Enforced in a PreToolUse hook rather than `canUseTool`, because the run
 * still uses `bypassPermissions` — a document has to be writable, and under
 * `permissionMode: "plan"` it would not be. Hooks fire regardless of
 * permission mode, which is the same property the background-delegation
 * override relies on.
 *
 * Returns a refusal reason, or null when the call is allowed.
 */
function docsModeRefusal(toolName: string, input: Record<string, unknown> | undefined, envDir: string): string | null {
  const DELIVERABLES = `${envDir}/extracontext/`;

  if (toolName === "Edit" || toolName === "Write" || toolName === "MultiEdit" || toolName === "NotebookEdit") {
    const raw = input?.file_path ?? input?.notebook_path;
    const target = typeof raw === "string" ? raw : "";
    // Relative paths resolve against the env root, which is the cwd.
    const absolute = target.startsWith("/") ? target : `${envDir}/${target.replace(/^\.\//, "")}`;
    if (absolute.startsWith(DELIVERABLES)) return null;
    return (
      `Docs mode is on: documents are written under ./extracontext/ai/, and ` +
      `"${target || "that path"}" is outside it. Source files are not yours to change right now. ` +
      `Write the document instead, and describe the code change in it.`
    );
  }

  if (toolName === "Bash" || toolName === "BashOutput" || toolName === "KillShell") {
    // Same reasoning as plan mode: `git log` and `git push` are one string
    // apart, and a mode that a shell pipe talks out of is not a mode. Reads
    // go through Read/Grep/Glob, which stay available.
    return (
      `Docs mode is on, so the shell is unavailable. Use Read, Grep and Glob to ` +
      `look at the code, and write what you find into the document.`
    );
  }

  if (isStateChangingTool(toolName)) {
    return `Docs mode is on: \`${toolName}\` changes state. Record what should happen in the document instead.`;
  }
  return null;
}

/** Tool names a sub-agent message is invoking, for the progress heartbeat. */
function subagentToolNames(msg: unknown): string[] {
  const content = (msg as { message?: { content?: unknown } }).message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const b = block as { type?: string; name?: string };
    return b?.type === "tool_use" && b.name ? [b.name] : [];
  });
}

function applySubagentCaps(env: Record<string, string | undefined>): void {
  const defaults: Record<string, string> = {
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "3",
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!env[key]) env[key] = value;
  }
}

/**
 * Maps a non-success SDK `result` (subtype + terminal_reason + errors[]) to a
 * user-facing message. `error_during_execution` is the catch-all the SDK emits
 * when its turn loop throws; `terminal_reason` and `errors[]` say why. We map
 * the cases a user can actually act on and otherwise fall back to surfacing
 * the raw error text so the turn never ends with a meaningless code.
 */
export function friendlyResultError(subtype: string, terminalReason?: string | null, errors?: string[]): string {
  const detail = errors && errors.length ? ` (${errors.join("; ")})` : "";
  switch (terminalReason) {
    case "prompt_too_long":
      return "The conversation grew too long for the model's context window. Start a new chat, or remove some attached repos/files to shrink the context.";
    case "model_error":
      return `The model returned an error mid-turn${detail}. Please try again.`;
    case "blocking_limit":
    case "rapid_refill_breaker":
      return "Anthropic usage limit reached — please wait a moment and try again.";
    case "stop_hook_prevented":
    case "hook_stopped":
      return "The turn was stopped by a configured hook before completing.";
    case "aborted_streaming":
    case "aborted_tools":
      return "The run was interrupted before it finished.";
  }
  if (subtype === "error_max_turns")
    return "The AI hit its maximum number of turns before finishing. Try a more focused request.";
  if (subtype === "error_max_budget_usd") return "The AI hit its per-run cost limit before finishing.";
  return `AI request failed (${subtype})${detail}.`;
}

export type DebugEvent =
  /** Emitted once per turn, immediately after the model router decides which Claude model handles this turn. Only emitted when debugMode is on so users can see auto-routing decisions live. */
  | {
      type: "debug_routed_model";
      model: string;
      /** True when the env/workspace setting was "auto" (router actually ran). False when a specific model id was pinned. */
      auto: boolean;
      /** Tier the auto router classified the prompt into (only set when `auto` is true). */
      tier?: string;
    }
  /** Every raw SDK message type — first, how long since query() started; next, how long since the previous event. Only emitted when debugMode is on. */
  | {
      type: "debug_sdk_event";
      sdkType: string;
      sdkSubtype?: string;
      sinceStartMs: number;
      sinceLastMs: number;
      summary?: string;
    }
  | {
      type: "debug_meta";
      model?: string;
      numTurns?: number;
      durationMs?: number;
      durationApiMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheCreationTokens?: number;
      cacheReadTokens?: number;
      totalCostUsd?: number;
      toolCallsByName: Record<string, number>;
      /** The turn's user prompt (verbatim). */
      userPrompt?: string;
      /** Our workspace/env-specific system-prompt suffix, appended after the `claude_code` preset. */
      systemAppend?: string;
      /** Approximate length of the SDK's `claude_code` preset (we can't read the text itself — the SDK doesn't expose it). */
      systemPresetNote?: string;
    }
  /**
   * Pre-API waterfall — emitted once per turn, just before the SDK call. Lets
   * the debug panel show where time goes between "user hit send" and "model
   * starts responding": queue wait, context build, dispatch overhead. All
   * timestamps are ms offsets from `receivedAt` (which is itself a wall-clock
   * epoch ms so multiple turns can be aligned on the same axis).
   */
  | {
      type: "debug_phases";
      /** Wall-clock epoch ms when the user message hit `MessagesService.postMessage`. */
      receivedAt: number;
      /** Ms from receivedAt to when `ActiveRunsService.execute()` started this turn. Captures queue wait + dispatch overhead. */
      dispatchAt: number;
      /** Ms from receivedAt to the start of `ChatContextService.build()`. */
      ctxBuildStartAt: number;
      /** Ms from receivedAt to the end of `ChatContextService.build()`. */
      ctxBuildDoneAt: number;
      /** Ms from receivedAt to the SDK `query()` call returning. */
      queryStartAt: number;
      /** Short SHA-256 prefix of `systemAppend`. Same hash across turns ⇒ stable prefix ⇒ prompt cache should hit. */
      systemAppendSha256: string;
      /** Byte length of `systemAppend`. Cache miss is much costlier when this grows. */
      systemAppendBytes: number;
    }
  /**
   * Per-tool round-trip — emitted when a `tool_result` lands for a previously
   * seen `tool_use`. `durationMs` is wall-clock from the model emitting the
   * tool call to the runner returning a result, so it includes both tool
   * execution and any inter-event scheduling cost.
   */
  | {
      type: "debug_tool_latency";
      toolUseId: string;
      name: string;
      durationMs: number;
      isError?: boolean;
    };

export type ChatEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /** `id` is the model-assigned tool_use_id — present in production, optional only because some legacy callers may not set it. UI uses it to correlate `debug_tool_latency` back to the right card. */
  | { type: "tool_use"; name: string; input: unknown; id?: string }
  | { type: "tool_result"; toolUseId: string; isError?: boolean }
  | { type: "done"; fullText: string; cost?: number; durationMs?: number }
  | { type: "error"; message: string }
  /**
   * The model called `AskUserQuestion`. The turn is parked inside the tool
   * call until the browser POSTs an answer (or the question times out), so
   * this event is pushed from `canUseTool` via the side channel rather than
   * from the SDK message loop.
   */
  | {
      type: "ask_user_question";
      toolUseId: string;
      questions: PendingQuestion[];
    }
  /** The question is closed — answered, skipped, or timed out. Clears the card. */
  | { type: "ask_user_question_closed"; toolUseId: string; answered: boolean }
  /**
   * A delegated specialist used a tool. Its own messages are kept out of the
   * transcript (they would interleave with the parent's), which left the
   * person staring at a motionless card for minutes while real work happened.
   * This is the heartbeat: enough to show what the specialist is doing right
   * now and how far along it is, without reproducing its transcript.
   *
   * `toolUseId` is the PARENT's `Agent` tool_use id, so the UI can attach this
   * to the right card when more than one specialist is running.
   */
  | { type: "subagent_progress"; toolUseId: string; toolName: string; step: number }
  | DebugEvent;

/**
 * Narrow the SDK's `AskUserQuestion` input to what the UI needs. Defensive
 * rather than schema-validating: a malformed question should degrade to "let
 * the tool run unanswered", never throw inside `canUseTool` (which would kill
 * the turn).
 */
function parseQuestions(input: unknown): PendingQuestion[] {
  const raw = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(raw)) return [];
  const out: PendingQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") continue;
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== "string" || !question.trim()) continue;
    if (!Array.isArray(options)) continue;
    const parsedOptions = options.flatMap((o) => {
      if (!o || typeof o !== "object") return [];
      const { label, description, preview } = o as Record<string, unknown>;
      if (typeof label !== "string" || !label.trim()) return [];
      return [
        {
          label,
          description: typeof description === "string" ? description : "",
          ...(typeof preview === "string" && preview ? { preview } : {}),
        },
      ];
    });
    if (parsedOptions.length === 0) continue;
    out.push({
      question,
      header: typeof header === "string" ? header : "",
      multiSelect: multiSelect === true,
      options: parsedOptions,
    });
  }
  return out;
}

/** One-line summary of an SDK message for the debug panel — never throws. */
function summarizeSdkMessage(msg: unknown): string | undefined {
  if (!msg || typeof msg !== "object") return undefined;
  const m = msg as {
    type?: string;
    subtype?: string;
    message?: { content?: unknown };
    event?: { type?: string };
  };
  if (m.type === "stream_event") {
    const evType = m.event?.type;
    return evType ? `stream_event.${evType}` : "stream_event";
  }
  if (m.type === "assistant" || m.type === "user") {
    const content = m.message?.content;
    if (Array.isArray(content)) {
      const kinds = content.map((b) => (b && typeof b === "object" && "type" in b ? String(b.type) : "?")).join(",");
      return kinds ? `blocks:[${kinds}]` : undefined;
    }
  }
  if (m.type === "result") return m.subtype;
  return undefined;
}

/**
 * Pre-stream timestamps from upstream (controller → enqueue → execute).
 * All values are wall-clock epoch ms.
 */
type TurnMarks = {
  receivedAt: number;
  dispatchAt: number;
  ctxBuildStartAt: number;
  ctxBuildDoneAt: number;
};

/** Options for one chat turn, threaded through the engine methods unchanged. */
type TurnOptions = {
  prompt: string;
  context: ChatContext;
  /** Aborted by ActiveRunsService.interrupt() — both engines wire it through. */
  signal?: AbortSignal;
  /**
   * Pre-stream timestamps from upstream (controller → enqueue → execute).
   * Optional so direct callers (bench, tests) can omit them — when absent
   * we skip the `debug_phases` emit. All values are wall-clock epoch ms.
   */
  marks?: TurnMarks;
};

/** Narrowed SDK message shapes the per-type event emitters consume. */
type StreamEventSdkMessage = Extract<SDKMessage, { type: "stream_event" }>;
type AssistantSdkMessage = Extract<SDKMessage, { type: "assistant" }>;
type UserSdkMessage = Extract<SDKMessage, { type: "user" }>;
type ResultSdkMessage = Extract<SDKMessage, { type: "result" }>;

/** Mutable per-turn accumulator shared by the Agent SDK event emitters. */
type SdkTurnState = {
  fullText: string;
  // With includePartialMessages, the SDK emits stream_event deltas AND a
  // final "assistant" turn repeating the whole text. Track whether we saw
  // deltas so we can skip the repeat.
  sawTextDelta: boolean;
  sawThinkingDelta: boolean;
  firstTextAt: number | null;
  queryStart: number;
  debug: boolean;
  capturedSessionId: string | null;
  toolCallsByName: Record<string, number>;
  // Track tool_use → tool_result wall-clock per id so we can attribute
  // turn time to specific tools (the model rarely reports this and "the
  // model feels slow" often turns out to be a slow tool, not slow API).
  toolUseStartTimes: Map<string, { name: string; startMs: number }>;
  /** Tool calls made by delegated specialists this turn — drives the progress counter on the Agent card. */
  subagentSteps?: number;
};

@Injectable()
export class ChatStreamService {
  constructor(
    @InjectPinoLogger(ChatStreamService.name)
    private readonly logger: PinoLogger,
    private readonly claudeCode: ClaudeCodeEngineService,
    private readonly prisma: PrismaService,
    private readonly modelRouter: ModelRouterService,
    private readonly pendingQuestions: PendingQuestionsService,
    private readonly compute: EnvComputeService
  ) {}

  /**
   * Public entry point for a turn. Wraps the engine generator to keep the
   * env's activity timestamp fresh while the turn runs — an agent run can
   * easily outlive the Fargate idle timeout, and reaping a sandbox mid-run
   * would kill the very work keeping it busy. Throttled, so a chatty token
   * stream doesn't become a write storm.
   */
  async *stream(opts: {
    prompt: string;
    context: ChatContext;
    signal?: AbortSignal;
    marks?: {
      receivedAt: number;
      dispatchAt: number;
      ctxBuildStartAt: number;
      ctxBuildDoneAt: number;
    };
  }): AsyncGenerator<ChatEvent, void> {
    const envId = opts.context.envId;
    let lastTouch = 0;
    const touch = () => {
      const now = Date.now();
      if (now - lastTouch < ACTIVITY_TOUCH_INTERVAL_MS) return;
      lastTouch = now;
      void this.compute.touchActivity(envId);
    };

    touch();
    try {
      for await (const event of this.runTurn(opts)) {
        touch();
        yield event;
      }
    } finally {
      lastTouch = 0;
      touch();
    }
  }

  private async *runTurn(opts: TurnOptions): AsyncGenerator<ChatEvent, void> {
    await mkdir(opts.context.cwd, { recursive: true }).catch(() => {});

    const agent = opts.context.agent;
    this.logger.info(
      `Querying agent${agent ? ` "${agent.agentId}"` : ""} cwd=${opts.context.cwd} engine=${opts.context.chatEngine}`
    );

    // Prepend the speaker markdown block so resumed sessions retain speaker
    // attribution across turns (both engines use session resume).
    //
    // Except on a slash command: the CLI only expands `/name` when it is the
    // very first thing in the message, so a header in front of it turns the
    // command into literal text the model reads and shrugs at. The speaker is
    // named in the system prompt regardless — this header is the redundant
    // copy, so it is the one that gives way.
    if (!isSlashCommandPrompt(opts.prompt)) {
      opts = {
        ...opts,
        prompt: `${opts.context.speakerHeader}\n\n${opts.prompt}`,
      };
    }

    const routed = await this.resolveModelForTurn(opts);
    const model = routed.model;

    if (opts.context.debugMode) {
      yield {
        type: "debug_routed_model",
        model,
        auto: routed.auto,
        tier: routed.tier,
      };
    }

    if (opts.context.chatEngine === "claude_code") {
      const fellBackToAgentSdk = yield* this.streamViaClaudeCodeEngine(opts, model);
      if (!fellBackToAgentSdk) return;
    }

    yield* this.runAgentSdkTurn(opts, model);
  }

  /**
   * Resolve which Claude model handles this turn. "auto" runs the cheap
   * Haiku classifier; concrete ids are returned as-is. Never throws — falls
   * back to a safe default if the router can't reach the API.
   */
  private async resolveModelForTurn(
    opts: TurnOptions
  ): Promise<{ model: ConcreteModelId; auto: boolean; tier?: string }> {
    const routed = await this.modelRouter.resolve({
      envModelChoice: opts.context.envModelChoice,
      workspaceDefaultModel: opts.context.workspaceDefaultModel,
      apiKey: opts.context.anthropicApiKey,
      prompt: opts.prompt,
    });
    this.logger.info(
      `[router] env=${opts.context.envId} model=${routed.model}` +
        (routed.auto ? ` (auto${routed.tier ? `→${routed.tier}` : ""})` : "")
    );
    return routed;
  }

  /**
   * NEVER fall back to the in-process engine for a fargate env: the
   * Agent SDK path runs the AI on the platform host with the env dir
   * as cwd — the exact opposite of the isolation the sandbox
   * promises. Fail the turn instead.
   */
  private sandboxIsolationForbidsFallback(context: ChatContext): boolean {
    return context.computeTarget === "fargate";
  }

  /**
   * Claude Code engine path. Returns true when the turn should continue on
   * the in-process Agent SDK engine (local env whose runner failed preflight);
   * false when the turn was fully handled here — streamed to completion, or
   * failed on a sandbox env where falling back is forbidden.
   */
  private async *streamViaClaudeCodeEngine(
    opts: TurnOptions,
    model: ConcreteModelId
  ): AsyncGenerator<ChatEvent, boolean> {
    const preflightError = await this.claudeCode.preflight(opts.context);
    if (!preflightError) {
      yield* this.claudeCode.stream({ ...opts, model });
      return false;
    }
    if (this.sandboxIsolationForbidsFallback(opts.context)) {
      this.logger.error(`[claude-code] fargate sandbox unavailable (no fallback): ${preflightError}`);
      yield {
        type: "error",
        message: `Sandbox runner unavailable: ${preflightError}. Start the env and try again.`,
      };
      return false;
    }
    this.logger.warn(`[claude-code] preflight failed, falling back to Agent SDK: ${preflightError}`);
    yield {
      type: "text",
      delta: `_⚠ Claude Code runner unavailable — falling back to Agent SDK for this turn. (${preflightError})_\n\n`,
    };
    // Fall through to the Agent SDK path.
    return true;
  }

  /**
   * In-process Agent SDK engine: one `query()` call per turn with session
   * resume, streamed partial messages, and the AskUserQuestion side channel.
   */
  private async *runAgentSdkTurn(opts: TurnOptions, model: ConcreteModelId): AsyncGenerator<ChatEvent, void> {
    const agent = opts.context.agent;
    try {
      const env = this.buildAnthropicEnv(opts.context.anthropicApiKey);
      if (!env) {
        this.logger.error(
          `Agent query aborted${agent ? ` agent="${agent.agentId}"` : ""}: no Anthropic API key configured`
        );
        yield {
          type: "error",
          message:
            "No Anthropic API key configured. Add an API key in workspace Settings → Integrations, or set ANTHROPIC_API_KEY on the server.",
        };
        return;
      }

      this.dumpPromptForDebug(opts, agent);

      const debug = opts.context.debugMode;
      const queryStart = Date.now();
      let firstEventAt: number | null = null;
      let lastEventAt = queryStart;
      const state: SdkTurnState = {
        fullText: "",
        sawTextDelta: false,
        sawThinkingDelta: false,
        firstTextAt: null,
        queryStart,
        debug,
        capturedSessionId: null,
        toolCallsByName: {},
        toolUseStartTimes: new Map(),
      };

      if (debug && opts.marks) {
        yield this.buildDebugPhasesEvent(opts.marks, opts.context.systemAppend ?? "", queryStart);
      }

      // Bridge the upstream AbortSignal into the SDK's required AbortController.
      // We pre-construct one and forward `abort` so a single signal can drive
      // both this query AND the CLI engine path consistently.
      const sdkAbort = this.bridgeAbortSignal(opts.signal);

      const resumeSessionId = await this.resolveResumeSessionId(
        opts.context.sessionId,
        opts.context.cwd,
        agent?.agentId
      );

      // Events produced from inside canUseTool while the SDK loop is parked.
      const sideChannel = new SideChannel<ChatEvent>();

      const q = this.startSdkQuery({ opts, model, env, sdkAbort, resumeSessionId, sideChannel });

      // Merged so events pushed from canUseTool reach the browser while the
      // SDK loop is parked inside that same tool call.
      for await (const item of merge(q, sideChannel)) {
        if (item.kind === "side") {
          yield item.value;
          continue;
        }
        const msg = item.value;
        const now = Date.now();
        if (firstEventAt === null) {
          firstEventAt = now;
          this.logger.info(`[chat-stream] first SDK event after ${firstEventAt - queryStart}ms (type=${msg.type})`);
        }
        if (debug) {
          const sdkSubtype = (msg as { subtype?: string }).subtype;
          yield {
            type: "debug_sdk_event",
            sdkType: msg.type,
            sdkSubtype,
            sinceStartMs: now - queryStart,
            sinceLastMs: now - lastEventAt,
            summary: summarizeSdkMessage(msg),
          };
        }
        lastEventAt = now;

        if (msg.type === "system" && (msg as { subtype?: string }).subtype === "init") {
          const sid = (msg as { session_id?: string }).session_id;
          if (sid && !state.capturedSessionId) state.capturedSessionId = sid;
        }

        // Everything a sub-agent emits carries `parent_tool_use_id`. Those
        // messages must not reach the transcript: they are the specialist's
        // own reasoning and tool calls, and emitting them interleaves them
        // with the parent's — observed in production as the orchestrator's
        // sentence cut in half by the sub-agent's `Bash` card, which reads as
        // the chat having broken.
        //
        // What the user sees instead is the parent's own `Agent` tool card:
        // one entry, spinning while the specialist works, then its report. The
        // sub-agent's full transcript is a later feature (an expandable card);
        // until then, showing a readable subset beats showing a scrambled
        // superset.
        //
        // Dropping `result` here matters most: a sub-agent's result would hit
        // the `return` below and end the parent's turn early.
        const parentToolUseId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id;
        if (parentToolUseId) {
          // Dropped from the transcript, so the log is the ONLY record of what
          // a specialist did. Without the tool names and text it is impossible
          // to tell "it worked" from "it gave up in two seconds" after the
          // fact — which is exactly the question that comes up.
          const summary = describeSubagentMessage(msg);
          if (summary) this.logger.info(`[subagent] ${msg.type}: ${summary}`);
          for (const toolName of subagentToolNames(msg)) {
            state.subagentSteps = (state.subagentSteps ?? 0) + 1;
            yield {
              type: "subagent_progress",
              toolUseId: parentToolUseId,
              toolName,
              step: state.subagentSteps,
            };
          }
          continue;
        }

        if (msg.type === "stream_event") {
          yield* this.emitStreamDeltas(msg, state);
        } else if (msg.type === "assistant") {
          const assistantErrored = yield* this.emitAssistantBlocks(msg, state, agent);
          if (assistantErrored) return;
        } else if (msg.type === "user") {
          yield* this.emitToolResults(msg, state);
        } else if (msg.type === "result") {
          const r = msg as unknown as {
            subtype?: string;
            is_error?: boolean;
            num_turns?: number;
            permission_denials?: unknown[];
          };
          this.logger.info(
            `[chat-stream] result subtype=${r.subtype} isError=${r.is_error} ` +
              `turns=${r.num_turns} denials=${JSON.stringify(r.permission_denials ?? [])}`
          );
          yield* this.emitTurnResult(msg, state, opts, model, agent);
          return;
        } else if (msg.type === "rate_limit_event") {
          // Anthropic is throttling this key. Worth its own line: when it
          // fires, sub-agents get cut short and the model narrates a cause of
          // its own invention ("a connection problem on my side"). Knowing it
          // was a rate limit is the difference between a real bug and a
          // billing ceiling.
          this.logger.warn(
            `[chat-stream] rate limit: ${JSON.stringify((msg as { rate_limit_info?: unknown }).rate_limit_info)}`
          );
        } else if (msg.type !== "system") {
          // Everything we do not handle. `tool_progress` lives here, and it is
          // exactly what a backgrounded sub-agent would emit.
          this.logger.info(
            `[chat-stream] unhandled SDK message type=${msg.type} ` + `keys=${Object.keys(msg as object).join(",")}`
          );
        }
      }

      // The SDK iterator completed without ever emitting a `result` — both
      // the success and error result branches `return`, so reaching here
      // means the claude child exited mid-turn. The worst case is it
      // produced *zero* events (e.g. it couldn't traverse into its working
      // directory and died in startup): without this guard the turn ends as
      // a silent "done" with no text and no error, which is undebuggable
      // from the UI. Surface it instead.
      yield this.turnEndedWithoutResultError(firstEventAt !== null, agent);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { err: err instanceof Error ? err : new Error(String(err)) },
        `Agent stream exception${agent ? ` agent="${agent.agentId}"` : ""}: ${msg}`
      );
      yield { type: "error", message: msg };
    }
  }

  /**
   * Builds the child-process environment for the SDK query, routing the key
   * based on format. sk-ant-oat* → CLAUDE_CODE_OAUTH_TOKEN, sk-ant-api* →
   * ANTHROPIC_API_KEY. Mixing them up → "Invalid API key". Returns null when
   * no key is configured anywhere — the turn must fail with a clear message.
   */
  private buildAnthropicEnv(contextApiKey: string | null): Record<string, string | undefined> | null {
    const env: Record<string, string | undefined> = { ...process.env };
    const key = contextApiKey || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!key) return null;
    if (key.startsWith("sk-ant-oat")) {
      env.CLAUDE_CODE_OAUTH_TOKEN = key;
      delete env.ANTHROPIC_API_KEY;
    } else {
      env.ANTHROPIC_API_KEY = key;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    applySubagentCaps(env);
    return env;
  }

  /**
   * Full prompt dump for debugging — gated on CHAT_DEBUG_PROMPT=1.
   * Writes to stdout directly (logger adds pretty formatting that garbles
   * long multi-line blocks).
   */
  private dumpPromptForDebug(opts: TurnOptions, agent: ChatContext["agent"]): void {
    if (process.env.CHAT_DEBUG_PROMPT !== "1") return;
    const mcpServers = opts.context.mcpServers;
    const subagents = opts.context.subagents;
    const hasSubagents = Object.keys(subagents).length > 0;
    const enableProjectSources = opts.context.hasSkills;
    const divider = "═".repeat(80);
    const agentLabel = agent ? ` agent="${agent.agentId}"` : " (orchestrator)";
    const dump =
      `\n${divider}\n` +
      `[CHAT-DEBUG]${agentLabel} cwd=${opts.context.cwd}\n` +
      `${divider}\n` +
      `additionalDirectories: ${JSON.stringify(opts.context.additionalDirectories)}\n` +
      `mcpServers: ${JSON.stringify(Object.keys(mcpServers))}\n` +
      `extraAllowedTools: ${JSON.stringify(opts.context.extraAllowedTools)}\n` +
      `disallowedTools: ${JSON.stringify(opts.context.disallowedTools)}\n` +
      `subagents (keys): ${JSON.stringify(Object.keys(subagents))}\n` +
      (hasSubagents ? `subagents (full): ${JSON.stringify(subagents, null, 2)}\n` : "") +
      `hasSkills: ${opts.context.hasSkills}\n` +
      `settingSources: ${enableProjectSources ? '["project"]' : "(none)"}\n` +
      `───── SYSTEM PROMPT APPEND ─────\n` +
      `${opts.context.systemAppend}\n` +
      `───── USER PROMPT ─────\n` +
      `${opts.prompt}\n` +
      `${divider}\n`;
    process.stdout.write(dump);
  }

  /** See the `debug_phases` member of DebugEvent for field semantics. */
  private buildDebugPhasesEvent(marks: TurnMarks, systemAppend: string, queryStart: number): ChatEvent {
    return {
      type: "debug_phases",
      receivedAt: marks.receivedAt,
      dispatchAt: marks.dispatchAt - marks.receivedAt,
      ctxBuildStartAt: marks.ctxBuildStartAt - marks.receivedAt,
      ctxBuildDoneAt: marks.ctxBuildDoneAt - marks.receivedAt,
      queryStartAt: queryStart - marks.receivedAt,
      systemAppendSha256: createHash("sha256").update(systemAppend).digest("hex").slice(0, 16),
      systemAppendBytes: Buffer.byteLength(systemAppend, "utf8"),
    };
  }

  /**
   * Bridge the upstream AbortSignal into the SDK's required AbortController,
   * forwarding `abort` so a single signal can drive both this query AND the
   * CLI engine path consistently.
   */
  private bridgeAbortSignal(signal?: AbortSignal): AbortController {
    const sdkAbort = new AbortController();
    if (signal) {
      if (signal.aborted) sdkAbort.abort();
      else signal.addEventListener("abort", () => sdkAbort.abort(), { once: true });
    }
    return sdkAbort;
  }

  /**
   * Assembles the SDK `query()` call for one turn. Streaming input mode: hand
   * the SDK an async iterator of user messages instead of a string. We yield
   * one message per turn and let `resume` pick up the prior session, so the
   * SDK owns multi-turn context.
   */
  private startSdkQuery(args: {
    opts: TurnOptions;
    model: ConcreteModelId;
    env: Record<string, string | undefined>;
    sdkAbort: AbortController;
    resumeSessionId: string | null;
    sideChannel: SideChannel<ChatEvent>;
  }) {
    const { opts, model, env, sdkAbort, resumeSessionId, sideChannel } = args;
    const mcpServers = opts.context.mcpServers;
    const hasMcp = Object.keys(mcpServers).length > 0;
    const disallowedTools = opts.context.disallowedTools;
    const subagents = opts.context.subagents;
    const hasSubagents = Object.keys(subagents).length > 0;
    // Project setting sources are what make `.claude/` in the env dir mean
    // anything to the SDK: skills, and now slash commands. Commands are
    // materialized on every turn, so this is no longer conditional on skills.
    // It also means a repo that ships its own `.claude/commands/` just works.
    const enableProjectSources = true;

    async function* userMessages(): AsyncGenerator<SDKUserMessage> {
      yield {
        type: "user",
        message: { role: "user", content: opts.prompt },
        parent_tool_use_id: null,
      };
    }

    return query({
      prompt: userMessages(),
      options: {
        model,
        cwd: opts.context.cwd,
        additionalDirectories: opts.context.additionalDirectories,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: opts.context.systemAppend,
        },
        // Plan mode is enforced here, not asked for in the prompt. "Research
        // first, change nothing" is exactly the kind of instruction a model
        // follows until the moment it feels confident — at which point the
        // edit has already happened and the plan was theatre.
        permissionMode: opts.context.mode === "plan" ? "plan" : "bypassPermissions",
        // Would defeat plan mode: it is the flag that lets the run skip the
        // permission layer plan mode relies on.
        allowDangerouslySkipPermissions: opts.context.mode !== "plan",
        abortController: sdkAbort,
        env: env as Record<string, string>,
        ...(hasMcp && { mcpServers }),
        ...(disallowedTools.length > 0 && { disallowedTools }),
        ...(hasSubagents && { agents: subagents }),
        hooks: this.buildHooks(opts.context),
        ...(enableProjectSources && { settingSources: ["project" as const] }),
        ...(resumeSessionId && { resume: resumeSessionId }),
        // Reasoning depth. The SDK defaults to 'high' with adaptive thinking,
        // which on Opus 5 buys depth at a real cost in time-to-first-token —
        // measured in production at 4.5s median and 43s worst case, most of it
        // spent on tool work before any text reaches the user. 'medium' trades
        // some of that depth for a chat that answers while someone is watching.
        // Set per-turn rather than globally so a future router can raise it for
        // genuinely hard requests.
        effort: CHAT_EFFORT,
        includePartialMessages: true,
        canUseTool: this.buildCanUseTool(opts, sideChannel),
      },
    });
  }

  /**
   * Force sub-agent delegation to be synchronous.
   *
   * The SDK's `Agent` tool can launch a sub-agent in the BACKGROUND, handing
   * the caller a task id instead of an answer. In an interactive Claude Code
   * CLI that is fine — a scheduler notifies you and `TaskOutput` collects the
   * result. This backend runs one `query()` per turn with neither, and
   * `TaskOutput` / `TaskStop` are disallowed precisely because a turn here
   * cannot be resumed.
   *
   * The observed result, straight from the logs: the sub-agent starts, the
   * parent run ends 400ms later with `subtype=success`, and the user is left
   * reading "I've sent this to QA, I'll update you when it finishes" on a
   * conversation that has already ended. Nothing ever comes back.
   *
   * This is enforced in a PreToolUse hook rather than `canUseTool` because
   * `canUseTool` is never consulted for `Agent` under `bypassPermissions` —
   * verified in production, the guard there never fired once. Hooks run
   * regardless of permission mode, and `updatedInput` is applied before the
   * tool executes.
   */
  private buildHooks(context: ChatContext): NonNullable<Parameters<typeof query>[0]["options"]>["hooks"] {
    const docsMode = context.mode === "docs";
    const envDir = context.cwd;
    return {
      PreToolUse: [
        {
          // Everything, because the refusal list is decided per call.
          matcher: ".*",
          hooks: [
            async (input) => {
              if (!docsMode) return { continue: true };
              const { tool_name: toolName, tool_input: toolInput } = input as {
                tool_name?: string;
                tool_input?: Record<string, unknown>;
              };
              if (!toolName) return { continue: true };
              const refusal = docsModeRefusal(toolName, toolInput, envDir);
              if (!refusal) return { continue: true };
              this.logger.info(`[docs-mode] refused ${toolName}`);
              return {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: refusal,
                },
              };
            },
          ],
        },
        {
          // Both spellings: the tool is `Task` in some SDK versions, `Agent`
          // in others, and matching the wrong one fails open.
          matcher: "Agent|Task",
          hooks: [
            async (input) => {
              const { tool_name: toolName, tool_input: toolInput } = input as {
                tool_name?: string;
                tool_input?: Record<string, unknown>;
              };
              if (toolName !== "Agent" && toolName !== "Task") return { continue: true };
              if (toolInput?.run_in_background === false) return { continue: true };

              // Set unconditionally, not just when the model asked for
              // background. Per the SDK docs a spawned subagent runs in the
              // BACKGROUND BY DEFAULT — the tool returns
              // `status: "async_launched"` and "the report arrives in a later
              // turn" — and the documented way to make it wait is to ask in
              // the prompt. A prompt instruction fighting a default is exactly
              // as reliable as it sounds: observed working on one turn and
              // backgrounded on the next, with the model then inventing an
              // explanation for results that never arrived.
              //
              // This hook previously only fired when `run_in_background` was
              // already true, so it never fired at all.
              this.logger.warn(`[subagent] ${toolName} pinned to synchronous (background default overridden)`);
              return {
                continue: true,
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  updatedInput: { ...toolInput, run_in_background: false },
                },
              };
            },
          ],
        },
      ],
    };
  }

  /**
   * Only ever consulted for interactive tools — `bypassPermissions`
   * still short-circuits everything else, so ordinary tool calls
   * never round-trip through here. `AskUserQuestion` is the
   * exception: the SDK routes it through the permission channel
   * regardless of mode, and with no handler it auto-cancels (the
   * tool comes back as an error reading "Answer questions?").
   */
  private buildCanUseTool(opts: TurnOptions, sideChannel: SideChannel<ChatEvent>): CanUseTool {
    const askUserId = opts.context.speakerUserId;
    const planMode = opts.context.mode === "plan";
    return async (toolName, input, { toolUseID, signal }) => {
      // In plan mode this handler is consulted for real, and returning
      // "allow" by default would make the mode decorative. Deny what changes
      // state, and say why — the model needs to put it in the plan, not work
      // around it.
      if (planMode && isStateChangingTool(toolName)) {
        return {
          behavior: "deny",
          message:
            `Plan mode is on, so \`${toolName}\` is unavailable. Do not try another route to the ` +
            `same change. Finish researching, then describe this step in the plan and call ` +
            `ExitPlanMode; it runs once the plan is approved.`,
        };
      }

      if (planMode && toolName === "ExitPlanMode") {
        const plan = typeof (input as { plan?: unknown })?.plan === "string" ? (input as { plan: string }).plan : "";
        return this.approvePlan({ plan, toolUseID, signal, askUserId, opts, sideChannel });
      }

      if (toolName !== "AskUserQuestion") return { behavior: "allow" };

      const questions = parseQuestions(input);
      if (questions.length === 0) {
        this.logger.warn(`AskUserQuestion ${toolUseID} had no parsable questions — allowing unanswered`);
        return { behavior: "allow" };
      }

      sideChannel.push({
        type: "ask_user_question",
        toolUseId: toolUseID,
        questions,
      });

      const outcome = await this.pendingQuestions.register({
        toolUseId: toolUseID,
        sessionId: opts.context.sessionId,
        envId: opts.context.envId,
        askedOfUserId: askUserId,
        questions,
        signal,
      });

      sideChannel.push({
        type: "ask_user_question_closed",
        toolUseId: toolUseID,
        answered: outcome.answered,
      });

      if (!outcome.answered) {
        // Deny rather than allow-with-nothing: the model gets a reason
        // it can act on ("they skipped it") instead of an empty answer
        // set it would have to guess about.
        return { behavior: "deny", message: outcome.reason };
      }
      return {
        behavior: "allow",
        updatedInput: {
          ...input,
          answers: outcome.answers,
          ...(outcome.annotations && { annotations: outcome.annotations }),
        },
      };
    };
  }

  /**
   * Plan approval, built on the AskUserQuestion machinery rather than a second
   * parallel one: the shape is identical — park the turn inside a tool call,
   * show a card, wait for a click, resume — and that path is already proven in
   * production through reconnects and timeouts.
   *
   * Approval turns plan mode OFF for the session before allowing the tool, so
   * the follow-up turn can actually build. Doing it the other way round leaves
   * an approved plan that still cannot run.
   */
  private async approvePlan(args: {
    plan: string;
    toolUseID: string;
    signal: AbortSignal;
    askUserId: string;
    opts: TurnOptions;
    sideChannel: SideChannel<ChatEvent>;
  }): Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string }> {
    const { plan, toolUseID, signal, askUserId, opts, sideChannel } = args;
    const questions: PendingQuestion[] = [
      {
        question: plan.trim() || "Ready to start — approve this plan?",
        header: "Plan",
        multiSelect: false,
        options: [
          { label: "Approve — go ahead", description: "Leave plan mode and start building." },
          { label: "Keep planning", description: "Stay in plan mode; tell the agent what to change." },
        ],
      },
    ];

    sideChannel.push({ type: "ask_user_question", toolUseId: toolUseID, questions });
    const outcome = await this.pendingQuestions.register({
      toolUseId: toolUseID,
      sessionId: opts.context.sessionId,
      envId: opts.context.envId,
      askedOfUserId: askUserId,
      questions,
      signal,
    });
    sideChannel.push({ type: "ask_user_question_closed", toolUseId: toolUseID, answered: outcome.answered });

    const answer = outcome.answered ? Object.values(outcome.answers ?? {})[0] : undefined;
    const approved = typeof answer === "string" && answer.startsWith("Approve");

    if (!approved) {
      return {
        behavior: "deny",
        message: outcome.answered
          ? `Not approved yet${typeof answer === "string" ? `: ${answer}` : ""}. Stay in plan mode, address the feedback, and propose again.`
          : outcome.reason,
      };
    }

    if (opts.context.sessionId) {
      await this.prisma.client.chatSession.update({
        where: { id: opts.context.sessionId },
        data: { mode: "build" },
      });
    }
    this.logger.info(`[plan] approved for session=${opts.context.sessionId ?? "-"}`);
    return { behavior: "allow" };
  }

  /** Streamed partial-message deltas: text and thinking tokens as they arrive. */
  private *emitStreamDeltas(msg: StreamEventSdkMessage, state: SdkTurnState): Generator<ChatEvent, void> {
    const inner = (
      msg as {
        event?: {
          type?: string;
          delta?: { type?: string; text?: string; thinking?: string };
        };
      }
    ).event;
    if (inner?.type === "content_block_delta" && inner.delta) {
      if (inner.delta.type === "text_delta" && inner.delta.text) {
        if (state.firstTextAt === null) {
          state.firstTextAt = Date.now();
          this.logger.info(`[chat-stream] first text token after ${state.firstTextAt - state.queryStart}ms`);
        }
        state.fullText += inner.delta.text;
        state.sawTextDelta = true;
        yield { type: "text", delta: inner.delta.text };
      } else if (inner.delta.type === "thinking_delta" && inner.delta.thinking) {
        state.sawThinkingDelta = true;
        yield { type: "thinking", delta: inner.delta.thinking };
      }
    }
  }

  /**
   * Final assistant-turn blocks: text (skipped when deltas already streamed
   * it), tool_use, and thinking. Returns true when the assistant reported an
   * error — the turn must end immediately.
   */
  private *emitAssistantBlocks(
    msg: AssistantSdkMessage,
    state: SdkTurnState,
    agent: ChatContext["agent"]
  ): Generator<ChatEvent, boolean> {
    if (msg.error) {
      this.logger.error(`Agent assistant error (${msg.error})${agent ? ` agent="${agent.agentId}"` : ""}`);
      yield { type: "error", message: friendlyAuthError(msg.error) };
      return true;
    }
    const content = msg.message.content;
    for (const block of content) {
      if (block.type === "text") {
        // Deltas already streamed this text — don't re-emit.
        if (state.sawTextDelta) continue;
        if (state.firstTextAt === null) {
          state.firstTextAt = Date.now();
          this.logger.info(`[chat-stream] first text token after ${state.firstTextAt - state.queryStart}ms`);
        }
        state.fullText += block.text;
        yield { type: "text", delta: block.text };
      } else if (block.type === "tool_use") {
        state.toolCallsByName[block.name] = (state.toolCallsByName[block.name] ?? 0) + 1;
        const toolUseId = (block as { id?: string }).id;
        if (toolUseId) {
          state.toolUseStartTimes.set(toolUseId, {
            name: block.name,
            startMs: Date.now(),
          });
        }
        yield {
          type: "tool_use",
          name: block.name,
          input: block.input,
          id: toolUseId,
        };
      } else if (block.type === "thinking") {
        if (state.sawThinkingDelta) continue;
        const thinkingText = (block as { thinking?: string }).thinking ?? "";
        if (thinkingText) yield { type: "thinking", delta: thinkingText };
      }
    }
    return false;
  }

  /** `user` messages echo tool results — surface them (plus per-tool latency in debug mode). */
  private *emitToolResults(msg: UserSdkMessage, state: SdkTurnState): Generator<ChatEvent, void> {
    const content = msg.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (typeof block === "object" && block !== null && "type" in block && block.type === "tool_result") {
        const tr = block as { tool_use_id: string; is_error?: boolean };
        yield {
          type: "tool_result",
          toolUseId: tr.tool_use_id,
          isError: tr.is_error,
        };
        if (state.debug) {
          const start = state.toolUseStartTimes.get(tr.tool_use_id);
          if (start) {
            yield {
              type: "debug_tool_latency",
              toolUseId: tr.tool_use_id,
              name: start.name,
              durationMs: Date.now() - start.startMs,
              isError: tr.is_error,
            };
            state.toolUseStartTimes.delete(tr.tool_use_id);
          }
        }
      }
    }
  }

  /**
   * Terminal `result` message: on success, persist the SDK session id and
   * emit `done` (plus `debug_meta` in debug mode); otherwise map the failure
   * to a user-facing error. The caller returns after this — a result always
   * ends the turn.
   */
  private async *emitTurnResult(
    msg: ResultSdkMessage,
    state: SdkTurnState,
    opts: TurnOptions,
    model: ConcreteModelId,
    agent: ChatContext["agent"]
  ): AsyncGenerator<ChatEvent, void> {
    if (msg.subtype === "success" && !msg.is_error) {
      this.logger.info(
        `Agent query done${agent ? ` agent="${agent.agentId}"` : ""} cost=$${msg.total_cost_usd?.toFixed(4) ?? "?"} duration=${msg.duration_ms ?? "?"}ms turns=${(msg as { num_turns?: number }).num_turns ?? "?"} session=${state.capturedSessionId ?? "-"}`
      );
      await this.persistSdkSessionId(opts.context.sessionId, state.capturedSessionId);
      if (state.debug) {
        const r = msg as {
          duration_ms?: number;
          duration_api_ms?: number;
          num_turns?: number;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_creation_input_tokens?: number;
            cache_read_input_tokens?: number;
          };
          total_cost_usd?: number;
        };
        yield {
          type: "debug_meta",
          model,
          numTurns: r.num_turns,
          durationMs: r.duration_ms,
          durationApiMs: r.duration_api_ms,
          inputTokens: r.usage?.input_tokens,
          outputTokens: r.usage?.output_tokens,
          cacheCreationTokens: r.usage?.cache_creation_input_tokens,
          cacheReadTokens: r.usage?.cache_read_input_tokens,
          totalCostUsd: r.total_cost_usd,
          toolCallsByName: state.toolCallsByName,
          userPrompt: opts.prompt,
          systemAppend: opts.context.systemAppend,
          systemPresetNote:
            "The SDK's `claude_code` preset (large system prompt with tool instructions, CWD hints, git context, etc.) is prepended to the text below but not exposed by the SDK — we can't display it verbatim. The input-token count above includes it.",
        };
      }
      yield {
        type: "done",
        fullText: state.fullText || msg.result,
        cost: msg.total_cost_usd,
        durationMs: msg.duration_ms,
      };
    } else {
      const httpStatus = msg.subtype === "success" ? (msg.api_error_status ?? null) : null;
      // Error result subtypes (error_during_execution, error_max_turns,
      // …) carry the real cause in `errors[]` and `terminal_reason`. The
      // generic subtype alone is undebuggable, so pull both through to
      // the log and the user-facing message.
      const errResult = msg as {
        errors?: string[];
        terminal_reason?: string;
      };
      const errors = errResult.errors ?? [];
      const terminalReason = errResult.terminal_reason;
      this.logger.error(
        `Agent query failed (${msg.subtype}${httpStatus ? ` http=${httpStatus}` : ""}${terminalReason ? ` terminal_reason=${terminalReason}` : ""})${agent ? ` agent="${agent.agentId}"` : ""}` +
          (errors.length ? ` errors=${JSON.stringify(errors)}` : "")
      );
      yield {
        type: "error",
        message: httpStatus
          ? friendlyAuthError(null, httpStatus)
          : friendlyResultError(msg.subtype, terminalReason, errors),
      };
    }
  }

  /**
   * The error for a turn whose SDK iterator ended with no `result` event —
   * zero events at all means the claude child died in startup; some events
   * means it exited mid-turn.
   */
  private turnEndedWithoutResultError(sawAnyEvent: boolean, agent: ChatContext["agent"]): ChatEvent {
    if (!sawAnyEvent) {
      this.logger.error(
        `Agent stream produced no SDK events${agent ? ` agent="${agent.agentId}"` : ""} — claude exited without output (is the working dir accessible to the claude user?)`
      );
      return {
        type: "error",
        message:
          "The AI runner produced no output and exited without responding. This usually means it couldn't start in its working directory — check the API server logs.",
      };
    }
    this.logger.error(`Agent stream ended without a result event${agent ? ` agent="${agent.agentId}"` : ""}`);
    return {
      type: "error",
      message: "The AI run ended unexpectedly without completing.",
    };
  }

  /**
   * Resolve the SDK `resume` id for this turn — but only if its transcript
   * still exists under the *current* cwd. The Agent SDK partitions transcripts
   * by cwd (`~/.claude/projects/<cwd-with-non-alnum→dash>/<id>.jsonl`), so a
   * stored `sdkSessionId` created under a different cwd (e.g. the repos base
   * dir was relocated) is unresumable: `query({ resume })` fails the whole turn
   * with `error_during_execution: No conversation found with session ID`, and
   * the resulting early child-exit has crashed the API process via an
   * unhandled EPIPE on the SDK's stdin pipe. Validating up-front lets us fall
   * back to a fresh session cleanly instead of issuing a doomed resume. The
   * next successful turn overwrites the stale id.
   */
  private async resolveResumeSessionId(
    sessionId: string | null,
    cwd: string,
    agentId?: string
  ): Promise<string | null> {
    if (!sessionId) return null;
    const stored =
      (
        await this.prisma.client.chatSession.findUnique({
          where: { id: sessionId },
          select: { sdkSessionId: true },
        })
      )?.sdkSessionId ?? null;
    if (!stored) return null;

    const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const projectDir = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const transcript = join(configDir, "projects", projectDir, `${stored}.jsonl`);
    if (existsSync(transcript)) return stored;

    this.logger.warn(
      `[chat-stream] resume transcript missing for session ${stored} (cwd=${cwd})${agentId ? ` agent="${agentId}"` : ""} — starting a fresh SDK session instead of a doomed resume`
    );
    return null;
  }

  private async persistSdkSessionId(sessionId: string | null, sdkSessionId: string | null): Promise<void> {
    if (!sessionId || !sdkSessionId) return;
    try {
      await this.prisma.client.chatSession.update({
        where: { id: sessionId },
        data: { sdkSessionId },
      });
    } catch (err) {
      this.logger.warn(
        `[chat-stream] failed to persist sdkSessionId: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/**
 * Does this turn begin with a slash command the CLI will expand?
 *
 * Narrow on purpose: a `/` that starts a path (`/etc/hosts`) or a sentence
 * ("/ is the root") is not a command, and treating it as one would silently
 * drop the speaker header off an ordinary message.
 */
function isSlashCommandPrompt(prompt: string): boolean {
  return /^\/[a-zA-Z][\w-]*(:[\w-]+)?(\s|$)/.test(prompt.trimStart());
}
