import { Injectable } from "@nestjs/common";
import { mkdir, rm, writeFile } from "fs/promises";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { ClaudeRunnerService } from "../runner/claude-runner.service";
import { FargateExecService, fargateApiBaseUrl } from "../compute/fargate/fargate-exec.service";
import { EnvCloneService } from "../env-clones/env-clone.service";
import { GitProxyService } from "../git-proxy/git-proxy.service";
import { PluginMcpBridgeService } from "../plugins/plugin-mcp-bridge.service";
import type { ChatContext } from "./chat-context.service";
import type { ChatEvent } from "./chat-stream.service";
import { CHAT_EFFORT, friendlyAuthError } from "./chat-stream.service";
import type { ConcreteModelId } from "./models";
import { DEFAULT_MODEL } from "./models";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";

/** Resolved at runtime from process.env so dev/prod can point the runner at a different host. */
function mcpBridgeBaseUrl(): string {
  return process.env.CLAUDE_RUNNER_MCP_BASE_URL || "http://host.docker.internal:4000/api/mcp";
}

/**
 * The slice of ChildProcess the stream loop consumes — both the local
 * `docker exec` child and the Fargate bridge handle satisfy it, keeping the
 * NDJSON loop transport-agnostic.
 */
type RunnerChild = {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  killed: boolean;
  exitCode: number | null;
  kill(signal?: NodeJS.Signals): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
};

const MCP_SERVER_NAMES = [
  "withvibe-env",
  "withvibe-workspace",
  "withvibe-member",
  "withvibe-docker",
  "withvibe-agent",
  "withvibe-human",
] as const;

type ClaudeCliEvent =
  | {
      type: "system";
      subtype?: string;
      session_id?: string;
    }
  | {
      type: "assistant";
      error?: string;
      message: {
        content: Array<
          | { type: "text"; text: string }
          | { type: "tool_use"; id?: string; name: string; input: unknown }
          | { type: "thinking"; thinking?: string }
        >;
      };
    }
  | {
      type: "user";
      message: {
        content: Array<{
          type?: string;
          tool_use_id?: string;
          is_error?: boolean;
        }>;
      };
    }
  | {
      type: "result";
      subtype?: string;
      is_error?: boolean;
      api_error_status?: number | null;
      total_cost_usd?: number;
      duration_ms?: number;
      duration_api_ms?: number;
      num_turns?: number;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
      session_id?: string;
      result?: string;
    }
  | {
      type: "stream_event";
      event?: {
        type?: string;
        delta?: {
          type?: string;
          text?: string;
          thinking?: string;
        };
      };
    };

/** Options for one CLI turn — set by ChatStreamService, threaded through unchanged. */
type CliStreamOptions = {
  prompt: string;
  context: ChatContext;
  /** Abort via ActiveRunsService.interrupt() — kills the docker exec child. */
  signal?: AbortSignal;
  /** Resolved by ChatStreamService (env override / workspace default / router). */
  model?: ConcreteModelId;
  /** Pre-stream waterfall marks — see ChatStreamService.stream for shape. */
  marks?: {
    receivedAt: number;
    dispatchAt: number;
    ctxBuildStartAt: number;
    ctxBuildDoneAt: number;
  };
};

/**
 * Async line iteration over the child's stdout — buffered NDJSON lines pulled
 * one at a time via `nextLine()`, null once the child has ended and the queue
 * drained.
 */
type NdjsonLinePump = {
  nextLine: () => Promise<string | null>;
  hasEnded: () => boolean;
  // Captured from the async 'error' handler — TS control-flow analysis
  // can't see the mutation, so we narrow manually at the read site.
  errorBox: { err: Error | null };
};

/** Rolling stderr capture — `text` always holds the most recent ≤32k chars. */
type StderrCapture = { text: string };

/** Mutable per-turn accumulator shared by the CLI event emitters. */
type CliTurnState = {
  fullText: string;
  capturedSessionId: string | null;
  // With --include-partial-messages, text streams as stream_event deltas;
  // the final `assistant` event then repeats the whole text. Track whether
  // we saw any streamed deltas this turn so we can skip those repeats.
  sawTextDelta: boolean;
  sawThinkingDelta: boolean;
  // Debug-mode timing/accounting — mirrors what the Agent SDK path emits in
  // chat-stream.service.ts so the UI debug panel works for both engines.
  debug: boolean;
  queryStart: number;
  toolCallsByName: Record<string, number>;
  // tool_use_id → (name, t0). The CLI's `assistant` event includes the id
  // on tool_use blocks, and `user`/`tool_result` echoes it — same matching
  // as the Agent SDK path.
  toolUseStartTimes: Map<string, { name: string; startMs: number }>;
};

/**
 * Runs the real `claude` CLI inside the env's runner container (via the
 * runner's exec seam — `docker exec` locally), streams its NDJSON output, and
 * emits the same `ChatEvent` shape the Agent SDK path emits — so the rest of
 * the system (UI, persistence, active-runs) is engine-agnostic.
 *
 * MCP parity is via HTTP — the runner calls back to the Nest API at
 * /api/mcp/:serverName with the bridge token baked into context. `--resume`
 * is auto-managed: first turn writes the captured session id onto
 * `ChatSession.claudeSessionId`; subsequent turns pass it via --resume.
 */
@Injectable()
export class ClaudeCodeEngineService {
  constructor(
    @InjectPinoLogger(ClaudeCodeEngineService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly runner: ClaudeRunnerService,
    private readonly fargateExec: FargateExecService,
    private readonly envClones: EnvCloneService,
    private readonly pluginMcp: PluginMcpBridgeService,
    private readonly gitProxy: GitProxyService
  ) {}

  /**
   * Fast pre-check — returns null on success, or an error string. Used by
   * ChatStreamService to decide whether to auto-fall-back to the Agent SDK
   * engine BEFORE any stream events reach the client (local envs only —
   * fargate envs never fall back; see ChatStreamService).
   */
  async preflight(context: ChatContext): Promise<string | null> {
    if (context.computeTarget === "fargate") {
      // The runner rides in the task; nothing to boot — just probe the bridge.
      return this.fargateExec.preflight(context.envId);
    }
    try {
      const name = await this.runner.ensureRunning(context.envId, context.workspaceId);
      this.logger.info(`[claude-code] runner ready: ${name}`);
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return msg;
    }
  }

  async *stream(opts: CliStreamOptions): AsyncGenerator<ChatEvent, void> {
    const { context, prompt } = opts;
    const envDir = this.envClones.envDir(context.workspaceId, context.envId);
    // Fargate envs have no shared filesystem: per-turn files travel to the
    // sandbox through the exec bridge instead of a bind mount, and the api
    // itself must be reachable from the task on a public URL.
    const isFargate = context.computeTarget === "fargate";

    const { hostTurnDir, containerTurnDir } = await this.prepareTurnDirs(envDir, isFargate);

    const fargateApiBase = isFargate ? fargateApiBaseUrl() : null;
    if (isFargate && !fargateApiBase) {
      yield {
        type: "error",
        message:
          "Fargate chat needs a publicly reachable api URL (set FARGATE_API_BASE_URL on the api) so the sandbox can call back for MCP tools.",
      };
      return;
    }

    const mcpConfigJson = await this.buildMcpConfigJson(context, isFargate, fargateApiBase);
    const mcpConfigHostPath = path.join(hostTurnDir, "mcp.json");
    const mcpConfigContainerPath = `${containerTurnDir}/mcp.json`;
    if (!isFargate) {
      await writeFile(mcpConfigHostPath, mcpConfigJson, "utf-8");
    }

    const resumeSessionId = await this.resolveResumeSessionId(context.sessionId);

    const execEnv = this.buildExecEnv(context, isFargate);
    if (!execEnv) {
      this.logger.error("[claude-code] run aborted: no Anthropic API key configured");
      yield {
        type: "error",
        message:
          "No Anthropic API key configured. Add an API key in workspace Settings → Integrations, or set ANTHROPIC_API_KEY on the server.",
      };
      return;
    }

    const claudeArgs = this.buildClaudeArgs({
      prompt,
      model: opts.model,
      context,
      envDir,
      isFargate,
      mcpConfigContainerPath,
      resumeSessionId,
    });

    this.logger.info(
      `[claude-code] exec claude in runner (env=${context.envId}, resume=${resumeSessionId ?? "-"}, tools-denied=${context.disallowedTools.length}, addl-dirs=${context.additionalDirectories.length})`
    );

    const child = await this.spawnRunnerChild({
      context,
      isFargate,
      claudeArgs,
      execEnv,
      mcpConfigContainerPath,
      mcpConfigJson,
    });

    const abortHandler = this.attachAbortHandler(child, opts.signal);
    const stderr = this.captureStderr(child);
    const pump = this.createNdjsonLinePump(child);

    const state: CliTurnState = {
      fullText: "",
      capturedSessionId: null,
      sawTextDelta: false,
      sawThinkingDelta: false,
      debug: context.debugMode,
      queryStart: Date.now(),
      toolCallsByName: {},
      toolUseStartTimes: new Map(),
    };
    let yieldedAnyEvent = false;
    let lastEventAt = state.queryStart;

    if (state.debug && opts.marks) {
      yield this.buildDebugPhasesEvent(opts.marks, context.systemAppend ?? "", state.queryStart);
    }

    try {
      while (true) {
        const line = await pump.nextLine();
        if (line === null) break;

        let event: ClaudeCliEvent | null = null;
        try {
          event = JSON.parse(line) as ClaudeCliEvent;
        } catch {
          // Non-JSON lines from the CLI go to debug logs; don't crash.
          this.logger.warn(`[claude-code] non-JSON stdout line: ${line.slice(0, 200)}`);
          continue;
        }

        yieldedAnyEvent = true;

        if (state.debug) {
          const now = Date.now();
          yield {
            type: "debug_sdk_event",
            sdkType: event.type,
            sdkSubtype: (event as { subtype?: string }).subtype,
            sinceStartMs: now - state.queryStart,
            sinceLastMs: now - lastEventAt,
            summary: this.summarizeCliEvent(event),
          };
          lastEventAt = now;
        }

        if (event.type === "system") {
          if (event.session_id && !state.capturedSessionId) {
            state.capturedSessionId = event.session_id;
          }
          continue;
        }

        if (event.type === "stream_event") {
          yield* this.emitStreamDeltas(event, state);
          continue;
        }

        if (event.type === "assistant") {
          const assistantErrored = yield* this.emitAssistantBlocks(event, state);
          if (assistantErrored) return;
          continue;
        }

        if (event.type === "user") {
          yield* this.emitToolResults(event, state);
          continue;
        }

        if (event.type === "result") {
          yield* this.emitTurnResult(event, state, opts, stderr);
          // Wait for child exit so finally{} runs deterministically.
          while (!pump.hasEnded()) {
            const more = await pump.nextLine();
            if (more === null) break;
          }
          return;
        }
      }

      // Fell out of the loop with no `result` event — the CLI exited without
      // finishing cleanly. Surface a readable error.
      yield this.exitedWithoutResultError(pump.errorBox.err, yieldedAnyEvent, stderr);
    } finally {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGTERM");
      }
      if (opts.signal) opts.signal.removeEventListener("abort", abortHandler);
      // Best-effort cleanup of scratch dir. Leaving it around isn't fatal but
      // clutters envDir across turns. (Fargate: the dir lives only inside the
      // task and dies with it.)
      if (!isFargate) {
        rm(hostTurnDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Per-turn scratch dir. Local: bind-mounted (host and container see
   * identical paths because envDir is mounted at /workspace). Fargate: the
   * path exists only inside the task; the bridge writes the files there.
   */
  private async prepareTurnDirs(
    envDir: string,
    isFargate: boolean
  ): Promise<{ hostTurnDir: string; containerTurnDir: string }> {
    const turnId = Date.now().toString(36) + "-" + randomUUID().slice(0, 8);
    const hostTurnDir = path.join(envDir, ".withvibe", "runner", turnId);
    const containerTurnDir = `/workspace/.withvibe/runner/${turnId}`;
    if (!isFargate) {
      await mkdir(hostTurnDir, { recursive: true });
      // HOME for the non-root claude process — must be writable for cache,
      // credentials, and the runtime's session store (used by --resume).
      await mkdir(path.join(envDir, ".withvibe", "home"), { recursive: true });
    }
    return { hostTurnDir, containerTurnDir };
  }

  /**
   * MCP config — one HTTP entry per bridged server, all sharing the session
   * bridge token. strict-mcp-config (in the CLI args) ensures nothing else is
   * loaded. Plugin MCP servers are added dynamically: any enabled plugin with
   * mcp.enabled=true that has a running instance reachable for this
   * chat context (env-scoped: this env, workspace-scoped: this workspace,
   * global: the single global instance) appears as an additional server.
   */
  private async buildMcpConfigJson(
    context: ChatContext,
    isFargate: boolean,
    fargateApiBase: string | null
  ): Promise<string> {
    const pluginServers = await this.pluginMcp.listMcpServersForContext({
      workspaceId: context.workspaceId,
      envId: context.envId,
    });
    const allServers: { name: string }[] = [
      ...MCP_SERVER_NAMES.map((name) => ({ name })),
      ...pluginServers.map((s) => ({ name: s.serverName })),
    ];
    // Local: the runner reaches the api via host.docker.internal. Fargate:
    // the task calls back over the public api URL.
    const mcpBase = isFargate ? `${fargateApiBase!.replace(/\/$/, "")}/api/mcp` : mcpBridgeBaseUrl();
    const mcpConfig = {
      mcpServers: Object.fromEntries(
        allServers.map(({ name }) => [
          name,
          {
            type: "http" as const,
            url: `${mcpBase}/${name}`,
            headers: {
              Authorization: `Bearer ${context.mcpBridgeToken}`,
            },
          },
        ])
      ),
    };
    return JSON.stringify(mcpConfig, null, 2);
  }

  /** Resume id from DB, if any. Null on first turn. */
  private async resolveResumeSessionId(sessionId: string | null): Promise<string | null> {
    if (!sessionId) return null;
    return (
      (
        await this.prisma.client.chatSession.findUnique({
          where: { id: sessionId },
          select: { claudeSessionId: true },
        })
      )?.claudeSessionId ?? null
    );
  }

  /**
   * Environment for the claude process inside the runner. API key routing
   * mirrors the Agent SDK path (sk-ant-oat* → OAuth token, everything else →
   * API key). Returns null when a local env has no key configured — the turn
   * must fail with a clear message. (Fargate needs no per-turn key; see below.)
   */
  private buildExecEnv(context: ChatContext, isFargate: boolean): Record<string, string> | null {
    const key = context.anthropicApiKey || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN || "";
    // HOME for the non-root claude process — must be writable for cache,
    // credentials, and the runtime's session store (used by --resume).
    const execEnv: Record<string, string> = {
      HOME: "/workspace/.withvibe/home",
    };
    if (isFargate) {
      // The key was baked into the runner container's environment at task
      // start — never send it over the bridge connection per-turn.
      //
      // Git, though, IS scoped per turn. The container-level GIT_CONFIG_* was
      // stamped at task start with the env's creator, because that is the only
      // identity that exists before anyone has acted. Overriding it here binds
      // this turn's git to whoever is actually speaking: their GitHub token
      // decides what the agent can reach, and their account is what a push is
      // recorded against. GIT_CONFIG_* applies to the whole process tree, so it
      // covers every git command the agent runs during the turn.
      Object.assign(execEnv, this.gitProxy.gitConfigEnvFor(context.envId, context.speakerUserId));
      return execEnv;
    }
    if (!key) return null;
    if (key.startsWith("sk-ant-oat")) {
      execEnv.CLAUDE_CODE_OAUTH_TOKEN = key;
    } else {
      execEnv.ANTHROPIC_API_KEY = key;
    }
    return execEnv;
  }

  /** The full `claude` CLI argv for one turn. */
  private buildClaudeArgs(args: {
    prompt: string;
    model?: ConcreteModelId;
    context: ChatContext;
    envDir: string;
    isFargate: boolean;
    mcpConfigContainerPath: string;
    resumeSessionId: string | null;
  }): string[] {
    const { prompt, model, context, envDir, isFargate, mcpConfigContainerPath, resumeSessionId } = args;
    const claudeArgs = [
      "claude",
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--input-format",
      "text",
      "--model",
      model ?? DEFAULT_MODEL,
      // Same reasoning depth the Agent SDK path sets — see CHAT_EFFORT. Kept
      // in step deliberately: a user who flips an env's engine should get the
      // same agent, not a differently-paced one.
      "--effort",
      CHAT_EFFORT,
      "--permission-mode",
      "bypassPermissions",
      "--append-system-prompt",
      context.systemAppend,
      "--mcp-config",
      mcpConfigContainerPath,
      "--strict-mcp-config",
    ];
    if (!isFargate) {
      for (const dir of context.additionalDirectories) {
        // Host paths are bind-mounted 1:1 (envDir is always at /workspace).
        // Rewrite so the CLI sees paths the runner's filesystem actually has.
        const rel = path.relative(envDir, dir);
        const containerPath = rel && !rel.startsWith("..") ? `/workspace/${rel}` : dir;
        claudeArgs.push("--add-dir", containerPath);
      }
    }
    if (context.disallowedTools.length > 0) {
      claudeArgs.push("--disallowedTools", context.disallowedTools.join(","));
    }
    if (resumeSessionId) {
      claudeArgs.push("--resume", resumeSessionId);
    }
    return claudeArgs;
  }

  /**
   * Start the claude process on the right transport. Local: `docker exec`
   * into the runner container. Fargate: the exec bridge, which also carries
   * the per-turn files (no shared filesystem).
   */
  private async spawnRunnerChild(args: {
    context: ChatContext;
    isFargate: boolean;
    claudeArgs: string[];
    execEnv: Record<string, string>;
    mcpConfigContainerPath: string;
    mcpConfigJson: string;
  }): Promise<RunnerChild> {
    const { context, isFargate, claudeArgs, execEnv, mcpConfigContainerPath, mcpConfigJson } = args;
    return isFargate
      ? await this.fargateExec.execStream(context.envId, {
          argv: claudeArgs,
          env: execEnv,
          cwd: "/workspace",
          files: { [mcpConfigContainerPath]: mcpConfigJson },
        })
      : this.runner.execStream(context.envId, {
          argv: claudeArgs,
          env: execEnv,
          cwd: "/workspace",
        });
  }

  /**
   * Hook the upstream abort signal so interrupt() kills the runner cleanly.
   * SIGTERM is proxied through to the claude CLI; it exits, stdout closes,
   * and our line-loop drains and exits. Returns the handler so the caller's
   * finally{} can unregister it.
   */
  private attachAbortHandler(child: RunnerChild, signal?: AbortSignal): () => void {
    const abortHandler = () => {
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // already gone
        }
      }
    };
    if (signal) {
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    }
    return abortHandler;
  }

  /** Rolling stderr capture, bounded so a chatty child can't balloon memory. */
  private captureStderr(child: RunnerChild): StderrCapture {
    const capture: StderrCapture = { text: "" };
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      capture.text += chunk;
      if (capture.text.length > 32_000) {
        capture.text = capture.text.slice(-32_000);
      }
    });
    return capture;
  }

  /** Turns the child's stdout chunks into an awaitable queue of NDJSON lines. */
  private createNdjsonLinePump(child: RunnerChild): NdjsonLinePump {
    child.stdout.setEncoding("utf-8");
    const lineQueue: string[] = [];
    const lineWaiters: Array<(line: string | null) => void> = [];
    let pending = "";
    let childEnded = false;
    // Captured from the async 'error' handler — TS control-flow analysis
    // can't see the mutation, so we narrow manually at the read site.
    const errorBox: { err: Error | null } = { err: null };

    const pushLine = (line: string) => {
      const w = lineWaiters.shift();
      if (w) w(line);
      else lineQueue.push(line);
    };
    const signalEnd = () => {
      childEnded = true;
      while (lineWaiters.length) lineWaiters.shift()!(null);
    };

    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      let idx = pending.indexOf("\n");
      while (idx !== -1) {
        const line = pending.slice(0, idx).trim();
        pending = pending.slice(idx + 1);
        if (line) pushLine(line);
        idx = pending.indexOf("\n");
      }
    });
    child.on("error", (err) => {
      errorBox.err = err instanceof Error ? err : new Error(String(err));
      signalEnd();
    });
    child.on("close", () => {
      if (pending.trim()) pushLine(pending.trim());
      pending = "";
      signalEnd();
    });

    const nextLine = (): Promise<string | null> =>
      new Promise((resolve) => {
        const q = lineQueue.shift();
        if (q !== undefined) resolve(q);
        else if (childEnded) resolve(null);
        else lineWaiters.push(resolve);
      });

    return { nextLine, hasEnded: () => childEnded, errorBox };
  }

  /** See the `debug_phases` member of DebugEvent for field semantics. */
  private buildDebugPhasesEvent(
    marks: NonNullable<CliStreamOptions["marks"]>,
    systemAppend: string,
    queryStart: number
  ): ChatEvent {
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

  /** Streamed partial-message deltas: text and thinking tokens as they arrive. */
  private *emitStreamDeltas(
    event: Extract<ClaudeCliEvent, { type: "stream_event" }>,
    state: CliTurnState
  ): Generator<ChatEvent, void> {
    const inner = event.event;
    if (inner?.type === "content_block_delta" && inner.delta) {
      if (inner.delta.type === "text_delta" && inner.delta.text) {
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
    event: Extract<ClaudeCliEvent, { type: "assistant" }>,
    state: CliTurnState
  ): Generator<ChatEvent, boolean> {
    if (event.error) {
      this.logger.error(`[claude-code] assistant error (${event.error})`);
      yield { type: "error", message: friendlyAuthError(event.error) };
      return true;
    }
    for (const block of event.message.content) {
      if (block.type === "text") {
        // If deltas already streamed this text, don't re-emit.
        if (state.sawTextDelta) continue;
        state.fullText += block.text;
        yield { type: "text", delta: block.text };
      } else if (block.type === "tool_use") {
        state.toolCallsByName[block.name] = (state.toolCallsByName[block.name] ?? 0) + 1;
        if (block.id) {
          state.toolUseStartTimes.set(block.id, {
            name: block.name,
            startMs: Date.now(),
          });
        }
        yield {
          type: "tool_use",
          name: block.name,
          input: block.input,
          id: block.id,
        };
      } else if (block.type === "thinking") {
        if (state.sawThinkingDelta) continue;
        const t = block.thinking ?? "";
        if (t) yield { type: "thinking", delta: t };
      }
    }
    return false;
  }

  /** `user` events echo tool results — surface them (plus per-tool latency in debug mode). */
  private *emitToolResults(
    event: Extract<ClaudeCliEvent, { type: "user" }>,
    state: CliTurnState
  ): Generator<ChatEvent, void> {
    if (!Array.isArray(event.message.content)) return;
    for (const block of event.message.content) {
      if (block?.type === "tool_result" && block.tool_use_id) {
        yield {
          type: "tool_result",
          toolUseId: block.tool_use_id,
          isError: block.is_error,
        };
        if (state.debug) {
          const start = state.toolUseStartTimes.get(block.tool_use_id);
          if (start) {
            yield {
              type: "debug_tool_latency",
              toolUseId: block.tool_use_id,
              name: start.name,
              durationMs: Date.now() - start.startMs,
              isError: block.is_error,
            };
            state.toolUseStartTimes.delete(block.tool_use_id);
          }
        }
      }
    }
  }

  /**
   * Terminal `result` event: on success, persist the CLI session id and emit
   * `done` (plus `debug_meta` in debug mode); otherwise map the failure to a
   * user-facing error. The caller drains the child and returns after this — a
   * result always ends the turn.
   */
  private async *emitTurnResult(
    event: Extract<ClaudeCliEvent, { type: "result" }>,
    state: CliTurnState,
    opts: CliStreamOptions,
    stderr: StderrCapture
  ): AsyncGenerator<ChatEvent, void> {
    if (event.session_id && !state.capturedSessionId) {
      state.capturedSessionId = event.session_id;
    }
    if (event.subtype === "success" && !event.is_error) {
      this.logger.info(
        `[claude-code] run done cost=$${event.total_cost_usd?.toFixed(4) ?? "?"} duration=${event.duration_ms ?? "?"}ms session=${state.capturedSessionId ?? "-"}`
      );
      await this.persistSessionId(opts.context.sessionId, state.capturedSessionId);
      if (state.debug) {
        yield {
          type: "debug_meta",
          model: opts.model ?? DEFAULT_MODEL,
          numTurns: event.num_turns,
          durationMs: event.duration_ms,
          durationApiMs: event.duration_api_ms,
          inputTokens: event.usage?.input_tokens,
          outputTokens: event.usage?.output_tokens,
          cacheCreationTokens: event.usage?.cache_creation_input_tokens,
          cacheReadTokens: event.usage?.cache_read_input_tokens,
          totalCostUsd: event.total_cost_usd,
          toolCallsByName: state.toolCallsByName,
          userPrompt: opts.prompt,
          systemAppend: opts.context.systemAppend,
          systemPresetNote:
            "The Claude Code CLI's built-in system prompt is applied by the CLI itself; only the --append-system-prompt suffix below is ours. The input-token count above includes the CLI's preset.",
        };
      }
      yield {
        type: "done",
        fullText: state.fullText || event.result || "",
        cost: event.total_cost_usd,
        durationMs: event.duration_ms,
      };
    } else {
      const httpStatus = event.api_error_status ?? null;
      this.logger.error(
        `[claude-code] run failed subtype=${event.subtype ?? "?"}${httpStatus ? ` http=${httpStatus}` : ""} stderr=${this.tail(stderr.text, 800)}`
      );
      yield {
        type: "error",
        message: httpStatus
          ? friendlyAuthError(null, httpStatus)
          : `Claude Code run failed (${event.subtype ?? "unknown"}).`,
      };
    }
  }

  /** The error for a turn whose CLI exited without emitting a `result` event. */
  private exitedWithoutResultError(
    childError: Error | null,
    yieldedAnyEvent: boolean,
    stderr: StderrCapture
  ): ChatEvent {
    if (childError) {
      return {
        type: "error",
        message: `Runner process error: ${childError.message}`,
      };
    }
    if (!yieldedAnyEvent) {
      return {
        type: "error",
        message: `Runner produced no output. stderr: ${this.tail(stderr.text, 600) || "(empty)"}`,
      };
    }
    return {
      type: "error",
      message: `Runner exited without a result event. stderr: ${this.tail(stderr.text, 600) || "(empty)"}`,
    };
  }

  private async persistSessionId(sessionId: string | null, claudeSessionId: string | null): Promise<void> {
    if (!sessionId || !claudeSessionId) return;
    try {
      await this.prisma.client.chatSession.update({
        where: { id: sessionId },
        data: { claudeSessionId },
      });
    } catch (err) {
      this.logger.warn(
        `[claude-code] failed to persist claudeSessionId: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private tail(s: string, max: number): string {
    if (s.length <= max) return s.trim();
    return "…" + s.slice(-max).trim();
  }

  /** One-line summary of a CLI NDJSON event for the debug panel — never throws. */
  private summarizeCliEvent(event: ClaudeCliEvent): string | undefined {
    if (event.type === "stream_event") {
      const evType = event.event?.type;
      return evType ? `stream_event.${evType}` : "stream_event";
    }
    if (event.type === "assistant" || event.type === "user") {
      const content = event.message?.content;
      if (Array.isArray(content)) {
        const kinds = content.map((b) => (b && typeof b === "object" && "type" in b ? String(b.type) : "?")).join(",");
        return kinds ? `blocks:[${kinds}]` : undefined;
      }
    }
    if (event.type === "result") return event.subtype;
    return undefined;
  }
}
