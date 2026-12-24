import { forwardRef, Inject, Injectable, OnModuleInit } from "@nestjs/common";
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { MessagesService } from "./messages.service";
import { ActiveRunsService } from "./active-runs.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { finalReportFor } from "./final-report";

/**
 * Delegation that does not block the conversation.
 *
 * The SDK's own sub-agents cannot do this here. They run inside the turn's
 * `query()` subprocess, so "background" lasts exactly as long as the turn:
 * when it ends the subprocess exits and the work dies with it. The docs are
 * explicit that a background sub-agent's report "arrives in a later turn" —
 * but a later turn is a new subprocess that never knew about it.
 *
 * So the task does not live inside the turn at all. It gets its own chat
 * session and its own run, which is a thing this codebase already does in two
 * places that work:
 *
 *   - `SecurityScanService` opens a separate session for the Security agent
 *     and runs it while the main chat stays open. The run lock is per-session
 *     (ActiveRunsService), so parallel sessions in one env are expected.
 *   - `slack_ask` ends the turn and delivers the answer later, by starting a
 *     fresh turn in the asking session with a hidden message.
 *
 * This is those two joined up: open a session, start it, return immediately;
 * when it finishes, start a turn in the parent session carrying the report.
 */

const MAX_RESULT_CHARS = 24_000;

@Injectable()
export class DelegatedTaskService implements OnModuleInit {
  constructor(
    @InjectPinoLogger(DelegatedTaskService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    // Both edges are genuinely circular and the cycle is the feature:
    // delegation starts a turn → a turn builds chat context → the context
    // exposes the delegation tool. Nest resolves it with forwardRef; the
    // alternative, duplicating `startSessionTurn`'s message-plus-enqueue
    // here, would drift from it the first time either side changed.
    @Inject(forwardRef(() => MessagesService))
    private readonly messages: MessagesService,
    @Inject(forwardRef(() => ActiveRunsService))
    private readonly activeRuns: ActiveRunsService
  ) {}

  onModuleInit() {
    // A callback rather than an injected dependency: ActiveRunsService is
    // upstream of MessagesService, which this service needs, so injecting it
    // the other way round would close a DI cycle.
    this.activeRuns.onRunFinished((sessionId, status) => {
      void this.deliverIfTask(sessionId, status).catch((err) =>
        this.logger.error(
          `[delegate] failed to deliver report for session=${sessionId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      );
    });
  }

  /**
   * Start a task and return its id immediately. The specialist's session is
   * created fresh per task — recycling one thread per agent would make the
   * parent's card point into the middle of a long scroll rather than at a run
   * with a beginning and an end.
   */
  async delegate(args: {
    envId: string;
    workspaceId: string;
    userId: string;
    parentSessionId: string;
    agentSlug: string;
    title: string;
    brief: string;
  }): Promise<{ ok: true; taskId: string } | { ok: false; error: string }> {
    const agent = await this.prisma.client.agent.findFirst({
      where: { workspaceId: args.workspaceId, slug: args.agentSlug },
      select: { id: true, slug: true },
    });
    if (!agent) {
      const available = await this.prisma.client.agent.findMany({
        where: { workspaceId: args.workspaceId },
        select: { slug: true },
        orderBy: { slug: "asc" },
      });
      return {
        ok: false,
        error: `No agent named "${args.agentSlug}" in this workspace. Available: ${
          available.map((a) => a.slug).join(", ") || "(none)"
        }.`,
      };
    }

    const disabled = await this.prisma.client.envAgentDisabled.findFirst({
      where: { envId: args.envId, agentId: agent.id },
      select: { agentId: true },
    });
    if (disabled) {
      return { ok: false, error: `The "${agent.slug}" agent is disabled in this env.` };
    }

    // The mode is inherited. Without this, delegating would be the way around
    // it: the parent cannot edit, the specialist it spawns can.
    const parent = await this.prisma.client.chatSession.findUnique({
      where: { id: args.parentSessionId },
      select: { mode: true },
    });

    const childSession = await this.prisma.client.chatSession.create({
      data: {
        envId: args.envId,
        userId: args.userId,
        agentId: agent.id,
        title: args.title,
        kind: "task",
        origin: "delegated",
        parentSessionId: args.parentSessionId,
        mode: parent?.mode ?? "build",
      },
      select: { id: true },
    });

    const task = await this.prisma.client.delegatedTask.create({
      data: {
        envId: args.envId,
        parentSessionId: args.parentSessionId,
        childSessionId: childSession.id,
        agentId: agent.id,
        agentSlug: agent.slug,
        brief: args.brief,
        title: args.title,
      },
      select: { id: true },
    });

    // Fire and forget — `startSessionTurn` enqueues and returns.
    await this.messages.startSessionTurn(
      args.userId,
      args.workspaceId,
      args.envId,
      childSession.id,
      this.buildKickoff(args.brief),
      { source: "delegated_task", taskId: task.id, parentSessionId: args.parentSessionId }
    );

    this.logger.info(
      `[delegate] task=${task.id} agent=${agent.slug} env=${args.envId} parent=${args.parentSessionId} child=${childSession.id}`
    );
    return { ok: true, taskId: task.id };
  }

  private buildKickoff(brief: string): string {
    return `${brief}

---

**You were delegated this task by another agent; there is no person in this thread.**

Nobody will answer a question here, so do not ask one. If the brief is
underspecified, do the part that is well-defined and say plainly what was
missing. Work until you have a real answer or a real blocker.

Your final message is the report. It is handed back verbatim to the agent that
delegated this, which will summarize it for whoever is reading. Make it
self-contained: what you did, what you found, exact paths and errors, and
anything you could not determine.`;
  }

  /**
   * Called for every finished run. Does nothing unless the session belongs to
   * a task that has not already been delivered.
   */
  private async deliverIfTask(sessionId: string, status: "done" | "error" | "interrupted"): Promise<void> {
    const task = await this.prisma.client.delegatedTask.findUnique({
      where: { childSessionId: sessionId },
      select: {
        id: true,
        envId: true,
        title: true,
        agentSlug: true,
        deliveredAt: true,
        parentSessionId: true,
        parentSession: { select: { id: true, userId: true, env: { select: { workspaceId: true } } } },
      },
    });
    if (!task || task.deliveredAt) return;

    const report = status === "done" ? await finalReportFor(this.prisma, sessionId) : null;

    // Claim the delivery before starting the parent turn. A duplicate
    // run_finished — a retry, a reconnect — would otherwise hand the same
    // report over twice, and the parent has no way to tell.
    const claimed = await this.prisma.client.delegatedTask.updateMany({
      where: { id: task.id, deliveredAt: null },
      data: {
        deliveredAt: new Date(),
        finishedAt: new Date(),
        status,
        result: report?.slice(0, MAX_RESULT_CHARS) ?? null,
      },
    });
    if (claimed.count === 0) return;

    const parent = task.parentSession;
    if (!parent) return;

    await this.messages.startSessionTurn(
      parent.userId,
      parent.env.workspaceId,
      task.envId,
      parent.id,
      this.buildHandback(task.agentSlug, task.title, status, report),
      { source: "delegated_task_result", taskId: task.id, agentSlug: task.agentSlug, status }
    );
    this.logger.info(`[delegate] task=${task.id} delivered status=${status} to parent=${parent.id}`);
  }

  private buildHandback(
    agentSlug: string,
    title: string,
    status: "done" | "error" | "interrupted",
    report: string | null
  ): string {
    const header = `[Delegated task finished — HIDDEN from the chat UI]`;

    if (status !== "done" || !report) {
      const why =
        status === "interrupted"
          ? "it was stopped before it finished"
          : status === "error"
            ? "it failed with an error"
            : "it produced no report";
      return [
        header,
        ``,
        `The task you handed to \`${agentSlug}\` ("${title}") did not complete: ${why}.`,
        ``,
        `Tell the person plainly that it did not finish and what you will do next.`,
        `Do NOT present partial or invented findings as results. If retrying is`,
        `sensible, say so and offer it rather than doing it silently.`,
      ].join("\n");
    }

    return [
      header,
      ``,
      `\`${agentSlug}\` finished the task you delegated ("${title}") and reported:`,
      ``,
      report,
      ``,
      `--- How to handle this ---`,
      ``,
      `This card is not shown to the person — they see only your reply, so they`,
      `are still waiting on you. Summarize the findings now, in the register you`,
      `use with them, and attribute them to \`${agentSlug}\`.`,
      ``,
      `Report what the specialist actually found. If it found problems, say so`,
      `even when the news is unwelcome; if it found nothing, say that rather`,
      `than padding. Offer the obvious next step when there is one.`,
    ].join("\n");
  }

  /** Current state of one task, for `check_task`. */
  async status(taskId: string, envId: string) {
    return this.prisma.client.delegatedTask.findFirst({
      where: { id: taskId, envId },
      select: { id: true, title: true, agentSlug: true, status: true, result: true, createdAt: true },
    });
  }

  createMcpServer(ctx: {
    envId: string;
    workspaceId: string;
    userId: string;
    sessionId: string;
  }): McpSdkServerConfigWithInstance {
    const self = this;
    return createSdkMcpServer({
      name: "withvibe-tasks",
      version: "1.0.0",
      tools: [
        tool(
          "delegate_task",
          "Hand a self-contained piece of work to a workspace specialist and get a task id back IMMEDIATELY. " +
            "The specialist works in its own session while this conversation stays open — the person can keep " +
            "talking to you. When it finishes, its report is delivered to you automatically as a new turn, and " +
            "you summarize it for them then. Use this for anything that takes real time: a QA pass in the " +
            "browser, a security review, an audit, a broad survey. The specialist CANNOT see this conversation, " +
            "so `brief` must contain everything it needs.",
          {
            agent_slug: z.string().describe("Slug of the workspace agent to delegate to, e.g. 'qa'."),
            title: z
              .string()
              .max(120)
              .describe("Short label for the task, shown to the person. E.g. 'QA pass on the login flow'."),
            brief: z
              .string()
              .describe(
                "The complete instruction. Include exact URLs, file paths, credentials to use, what to check, " +
                  "what has already been tried, and precisely what you want back. The specialist sees nothing else."
              ),
          },
          async (args) => {
            const res = await self.delegate({
              envId: ctx.envId,
              workspaceId: ctx.workspaceId,
              userId: ctx.userId,
              parentSessionId: ctx.sessionId,
              agentSlug: args.agent_slug,
              title: args.title,
              brief: args.brief,
            });
            if (!res.ok) {
              return { content: [{ type: "text" as const, text: res.error }], isError: true };
            }
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    `Task ${res.taskId} started — \`${args.agent_slug}\` is working on "${args.title}" now.\n\n` +
                    `Do NOT wait for it and do not call check_task in a loop: the report will be delivered to ` +
                    `you automatically when it finishes. End your turn by telling the person what you handed ` +
                    `over, so they can keep talking to you meanwhile.`,
                },
              ],
            };
          }
        ),
        tool(
          "check_task",
          "State of a task you delegated earlier. Only useful when the person asks whether it is done — the " +
            "report arrives on its own, so there is no need to poll.",
          { task_id: z.string() },
          async (args) => {
            const task = await self.status(args.task_id, ctx.envId);
            if (!task) {
              return {
                content: [{ type: "text" as const, text: `No task ${args.task_id} in this env.` }],
                isError: true,
              };
            }
            const elapsedSec = Math.round((Date.now() - task.createdAt.getTime()) / 1000);
            const detail =
              task.status === "running"
                ? `Still running (${elapsedSec}s so far). Tell the person it is still going; do not call this again in this turn.`
                : task.result
                  ? `Finished.\n\n${task.result}`
                  : `Finished with status "${task.status}" and no report.`;
            return {
              content: [{ type: "text" as const, text: `\`${task.agentSlug}\` — "${task.title}": ${detail}` }],
            };
          }
        ),
      ],
    });
  }
}
