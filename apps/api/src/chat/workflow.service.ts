import { forwardRef, Inject, Injectable, OnModuleInit } from "@nestjs/common";
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { MessagesService } from "./messages.service";
import { ActiveRunsService } from "./active-runs.service";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { finalReportFor } from "./final-report";

/**
 * Workflows: a named sequence of agent steps, run one at a time, each one
 * seeing what the previous ones reported.
 *
 * There is no scheduler here and no second execution engine. A step is a chat
 * session that runs a turn, exactly like a delegated task — the only new idea
 * is what happens when one finishes: instead of handing its report back to a
 * person, it starts the next step. The chain is driven by the same
 * `onRunFinished` callback the delegation path uses.
 *
 * What it deliberately does not do: branches, conditions, loops, retries,
 * parallel steps. A straight line covers the review-pipeline case this was
 * built for, and every one of those additions is a scheduler in disguise.
 */

const MAX_STEP_RESULT_CHARS = 16_000;
/** Enough prior context for a step to be useful; not so much it drowns. */
const MAX_PRIOR_CONTEXT_CHARS = 24_000;

@Injectable()
export class WorkflowService implements OnModuleInit {
  constructor(
    @InjectPinoLogger(WorkflowService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => MessagesService))
    private readonly messages: MessagesService,
    @Inject(forwardRef(() => ActiveRunsService))
    private readonly activeRuns: ActiveRunsService
  ) {}

  onModuleInit() {
    this.activeRuns.onRunFinished((sessionId, status) => {
      void this.onStepFinished(sessionId, status).catch((err) =>
        this.logger.error(
          `[workflow] advancing after session=${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`
        )
      );
    });
  }

  /**
   * Start a run and return immediately. The first step is enqueued; the rest
   * follow as each finishes.
   */
  async start(args: {
    workflowId: string;
    envId: string;
    workspaceId: string;
    userId: string;
    triggerSessionId: string | null;
  }): Promise<{ ok: true; runId: string; steps: number } | { ok: false; error: string }> {
    const workflow = await this.prisma.client.workflow.findFirst({
      where: { id: args.workflowId, workspaceId: args.workspaceId, deletedAt: null },
      include: { steps: { orderBy: { position: "asc" } } },
    });
    if (!workflow) return { ok: false, error: "Workflow not found in this workspace." };
    if (workflow.steps.length === 0) {
      return { ok: false, error: `"${workflow.name}" has no steps yet.` };
    }

    const run = await this.prisma.client.workflowRun.create({
      data: {
        workflowId: workflow.id,
        envId: args.envId,
        userId: args.userId,
        triggerSessionId: args.triggerSessionId,
        stepRuns: {
          create: workflow.steps.map((s) => ({ stepId: s.id, position: s.position })),
        },
      },
      select: { id: true },
    });

    this.logger.info(`[workflow] run=${run.id} "${workflow.name}" steps=${workflow.steps.length} env=${args.envId}`);
    await this.runStep(run.id, 0);
    return { ok: true, runId: run.id, steps: workflow.steps.length };
  }

  /** Start one step: create its session and enqueue the turn. */
  private async runStep(runId: string, position: number): Promise<void> {
    const run = await this.prisma.client.workflowRun.findUnique({
      where: { id: runId },
      include: {
        workflow: { include: { steps: { orderBy: { position: "asc" } } } },
        stepRuns: { orderBy: { position: "asc" } },
        env: { select: { workspaceId: true } },
      },
    });
    if (!run || run.status !== "running") return;

    const step = run.workflow.steps.find((s) => s.position === position);
    const stepRun = run.stepRuns.find((s) => s.position === position);
    if (!step || !stepRun) {
      await this.finishRun(runId, "done");
      return;
    }

    const session = await this.prisma.client.chatSession.create({
      data: {
        envId: run.envId,
        userId: run.userId,
        agentId: step.agentId,
        title: `${run.workflow.name} · ${step.name}`,
        kind: "task",
        origin: "workflow",
      },
      select: { id: true },
    });

    await this.prisma.client.$transaction([
      this.prisma.client.workflowStepRun.update({
        where: { id: stepRun.id },
        data: { status: "running", startedAt: new Date(), chatSessionId: session.id },
      }),
      this.prisma.client.workflowRun.update({
        where: { id: runId },
        data: { currentStep: position },
      }),
    ]);

    const priorContext = this.priorContext(
      run.workflow.steps,
      run.stepRuns.filter((s) => s.position < position)
    );

    await this.messages.startSessionTurn(
      run.userId,
      run.env.workspaceId,
      run.envId,
      session.id,
      this.buildStepPrompt({
        workflowName: run.workflow.name,
        stepName: step.name,
        position,
        total: run.workflow.steps.length,
        instructions: step.instructions,
        priorContext,
      }),
      { source: "workflow_step", runId, position }
    );
  }

  /** Previous steps' reports, as the next step's only view of what happened. */
  private priorContext(
    steps: { position: number; name: string }[],
    done: { position: number; status: string; result: string | null }[]
  ): string {
    if (done.length === 0) return "";
    const blocks = done
      .sort((a, b) => a.position - b.position)
      .map((s) => {
        const name = steps.find((st) => st.position === s.position)?.name ?? `Step ${s.position + 1}`;
        const body =
          s.status === "done"
            ? (s.result ?? "(finished without a report)")
            : `(did not complete — status "${s.status}")`;
        return `### ${s.position + 1}. ${name}\n\n${body}`;
      })
      .join("\n\n");
    return blocks.length > MAX_PRIOR_CONTEXT_CHARS
      ? `${blocks.slice(0, MAX_PRIOR_CONTEXT_CHARS)}\n\n…earlier steps truncated.`
      : blocks;
  }

  private buildStepPrompt(args: {
    workflowName: string;
    stepName: string;
    position: number;
    total: number;
    instructions: string;
    priorContext: string;
  }): string {
    const header =
      `You are running step ${args.position + 1} of ${args.total} in the ` +
      `"${args.workflowName}" workflow: **${args.stepName}**.`;

    const prior = args.priorContext
      ? `\n\n## What the earlier steps found\n\nThis is the only record of them — ` +
        `you cannot see their sessions. Build on it: do not redo work that is ` +
        `already reported here, and say so if you disagree with it.\n\n${args.priorContext}`
      : "";

    return `${header}

## Your step

${args.instructions}
${prior}

## Reporting

Nobody is reading this thread. Your final message is the step's report: it is
passed to the next step and folded into the summary a person eventually reads.

State what you checked, what you found, and what you could not determine.
Concrete findings with file paths and exact errors — a step that reports
"looks fine" without saying what it looked at is worse than one that reports
nothing, because it will be believed.

If your step cannot run at all (missing tooling, nothing to check), say that
plainly rather than inventing a result. Do not ask questions — there is no one
to answer, so make a reasonable call and record the assumption.`;
  }

  /**
   * Fired for every finished run. Advances the chain when the session belongs
   * to a workflow step, and does nothing otherwise.
   */
  private async onStepFinished(sessionId: string, status: "done" | "error" | "interrupted"): Promise<void> {
    const stepRun = await this.prisma.client.workflowStepRun.findUnique({
      where: { chatSessionId: sessionId },
      select: { id: true, runId: true, position: true, status: true },
    });
    if (!stepRun || stepRun.status !== "running") return;

    const report = status === "done" ? await finalReportFor(this.prisma, sessionId) : null;

    // Claim it before advancing: a duplicate run-finished would otherwise
    // start the next step twice, and two steps running at once is exactly
    // what the sequencing exists to prevent.
    const claimed = await this.prisma.client.workflowStepRun.updateMany({
      where: { id: stepRun.id, status: "running" },
      data: {
        status: status === "done" ? "done" : status,
        result: report?.slice(0, MAX_STEP_RESULT_CHARS) ?? null,
        finishedAt: new Date(),
      },
    });
    if (claimed.count === 0) return;

    const run = await this.prisma.client.workflowRun.findUnique({
      where: { id: stepRun.runId },
      include: { workflow: { include: { steps: { orderBy: { position: "asc" } } } } },
    });
    if (!run || run.status !== "running") return;

    // A failed step stops the run. Continuing would mean later steps
    // reasoning on a gap they cannot see — and a review pipeline that
    // reports "passed" with a step missing is worse than one that stops.
    if (status !== "done") {
      this.logger.warn(`[workflow] run=${run.id} stopped at step ${stepRun.position} (${status})`);
      await this.finishRun(run.id, "error");
      return;
    }

    const next = stepRun.position + 1;
    if (next < run.workflow.steps.length) {
      await this.runStep(run.id, next);
      return;
    }
    await this.finishRun(run.id, "done");
  }

  /** Assemble the report and hand it to whoever started the run. */
  private async finishRun(runId: string, status: "done" | "error"): Promise<void> {
    const run = await this.prisma.client.workflowRun.findUnique({
      where: { id: runId },
      include: {
        workflow: { include: { steps: { orderBy: { position: "asc" } } } },
        stepRuns: { orderBy: { position: "asc" } },
        env: { select: { workspaceId: true } },
      },
    });
    if (!run || run.status !== "running") return;

    const report = this.assembleReport(run.workflow.name, run.workflow.steps, run.stepRuns);

    const claimed = await this.prisma.client.workflowRun.updateMany({
      where: { id: runId, status: "running" },
      data: { status, report, finishedAt: new Date() },
    });
    if (claimed.count === 0) return;

    this.logger.info(`[workflow] run=${runId} finished status=${status}`);
    if (!run.triggerSessionId) return;

    await this.messages
      .startSessionTurn(
        run.userId,
        run.env.workspaceId,
        run.envId,
        run.triggerSessionId,
        [
          `[Workflow finished — HIDDEN from the chat UI]`,
          ``,
          `The "${run.workflow.name}" workflow ${
            status === "done" ? "completed" : "stopped early"
          }. Every step's report:`,
          ``,
          report,
          ``,
          `--- How to handle this ---`,
          ``,
          `This card is not shown to the person — they see only your reply.`,
          `Summarize it now in the register you use with them: what was checked,`,
          `what came back, and what they should do about it. Lead with anything`,
          `that blocks, and say plainly if a step did not complete. Do not`,
          `present a stopped run as a clean one.`,
        ].join("\n"),
        { source: "workflow_result", runId, status }
      )
      .catch((err) =>
        this.logger.error(
          `[workflow] run=${runId} report delivery failed: ${err instanceof Error ? err.message : String(err)}`
        )
      );
  }

  private assembleReport(
    workflowName: string,
    steps: { position: number; name: string; agentSlug: string | null }[],
    stepRuns: { position: number; status: string; result: string | null }[]
  ): string {
    return [
      `# ${workflowName}`,
      ...stepRuns.map((sr) => {
        const step = steps.find((s) => s.position === sr.position);
        const who = step?.agentSlug ? ` (${step.agentSlug})` : "";
        const mark = sr.status === "done" ? "✓" : sr.status === "pending" ? "—" : "✗";
        const body =
          sr.status === "done"
            ? (sr.result ?? "(finished without a report)")
            : sr.status === "pending"
              ? "_Not run — the workflow stopped before reaching this step._"
              : `_Did not complete (${sr.status})._`;
        return `\n## ${mark} ${sr.position + 1}. ${step?.name ?? "Step"}${who}\n\n${body}`;
      }),
    ].join("\n");
  }

  /** Workflows the agent can offer to run, for the prompt and the tool. */
  async listForPrompt(workspaceId: string): Promise<{ id: string; name: string; summary: string }[]> {
    const workflows = await this.prisma.client.workflow.findMany({
      where: { workspaceId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      include: { steps: { orderBy: { position: "asc" }, select: { name: true, agentSlug: true } } },
    });
    return workflows
      .filter((w) => w.steps.length > 0)
      .map((w) => ({
        id: w.id,
        name: w.name,
        summary: w.steps.map((s) => (s.agentSlug ? `${s.name} (${s.agentSlug})` : s.name)).join(" → "),
      }));
  }

  createMcpServer(ctx: {
    envId: string;
    workspaceId: string;
    userId: string;
    sessionId: string;
  }): McpSdkServerConfigWithInstance {
    const self = this;
    return createSdkMcpServer({
      name: "withvibe-workflows",
      version: "1.0.0",
      tools: [
        tool(
          "run_workflow",
          "Start one of this workspace's saved workflows against this env. Returns immediately — the steps run " +
            "one after another in their own sessions while this conversation stays open, and the combined report " +
            "is delivered to you when the last one finishes. Use `list_workflows` first if you are not sure of " +
            "the name.",
          { workflow_id: z.string().describe("Id of the workflow, from list_workflows.") },
          async (args) => {
            const res = await self.start({
              workflowId: args.workflow_id,
              envId: ctx.envId,
              workspaceId: ctx.workspaceId,
              userId: ctx.userId,
              triggerSessionId: ctx.sessionId,
            });
            if (!res.ok) {
              return { content: [{ type: "text" as const, text: res.error }], isError: true };
            }
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    `Workflow started — ${res.steps} step${res.steps === 1 ? "" : "s"}, running now (run ${res.runId}).\n\n` +
                    `Do NOT wait for it. The full report comes back to you automatically when the last step ` +
                    `finishes. End your turn by telling the person what is running and roughly what it covers.`,
                },
              ],
            };
          }
        ),
        tool("list_workflows", "The saved workflows in this workspace and the steps each one runs.", {}, async () => {
          const list = await self.listForPrompt(ctx.workspaceId);
          if (list.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "No workflows are set up in this workspace yet. They're defined in workspace Settings → Workflows.",
                },
              ],
            };
          }
          return {
            content: [
              {
                type: "text" as const,
                text: list.map((w) => `- **${w.name}** (id \`${w.id}\`): ${w.summary}`).join("\n"),
              },
            ],
          };
        }),
      ],
    });
  }
}
