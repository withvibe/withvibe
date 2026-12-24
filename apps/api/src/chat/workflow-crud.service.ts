import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";

export type WorkflowStepInput = {
  name: string;
  agentId: string | null;
  instructions: string;
};

/**
 * Definition and history for workflows. Execution lives in WorkflowService —
 * this is the part that never runs an agent, which keeps the editing path out
 * of the engine's dependency graph entirely.
 */
@Injectable()
export class WorkflowCrudService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService
  ) {}

  async list(userId: string, workspaceId: string) {
    await this.access.member(userId, workspaceId);
    const workflows = await this.prisma.client.workflow.findMany({
      where: { workspaceId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      include: {
        steps: {
          orderBy: { position: "asc" },
          include: { agent: { select: { id: true, slug: true, name: true } } },
        },
      },
    });
    return workflows.map((w) => ({
      id: w.id,
      name: w.name,
      description: w.description,
      steps: w.steps.map((s) => ({
        id: s.id,
        position: s.position,
        name: s.name,
        agent: s.agent,
        instructions: s.instructions,
      })),
    }));
  }

  async save(
    userId: string,
    workspaceId: string,
    input: { id?: string; name: string; description: string | null; steps: WorkflowStepInput[] }
  ) {
    await this.access.admin(userId, workspaceId);
    if (input.steps.length === 0) {
      throw new BadRequestException("A workflow needs at least one step.");
    }

    // Snapshot each step's agent slug, and reject one that belongs to another
    // workspace — the id arrives from the client and nothing else checks it.
    const agentIds = [...new Set(input.steps.map((s) => s.agentId).filter((id): id is string => !!id))];
    const agents = await this.prisma.client.agent.findMany({
      where: { id: { in: agentIds }, workspaceId },
      select: { id: true, slug: true },
    });
    if (agents.length !== agentIds.length) {
      throw new BadRequestException("A step references an agent that isn't in this workspace.");
    }
    const slugById = new Map(agents.map((a) => [a.id, a.slug]));

    const stepData = input.steps.map((s, position) => ({
      position,
      name: s.name.trim() || `Step ${position + 1}`,
      agentId: s.agentId,
      agentSlug: s.agentId ? (slugById.get(s.agentId) ?? null) : null,
      instructions: s.instructions,
    }));

    if (input.id) {
      const existing = await this.prisma.client.workflow.findFirst({
        where: { id: input.id, workspaceId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) throw new NotFoundException("Workflow not found");
      // Steps are replaced wholesale rather than diffed. Past runs keep their
      // own copies of what ran (WorkflowStepRun.result plus the step name in
      // the assembled report), so history survives an edit.
      await this.prisma.client.$transaction([
        this.prisma.client.workflowStep.deleteMany({ where: { workflowId: input.id } }),
        this.prisma.client.workflow.update({
          where: { id: input.id },
          data: {
            name: input.name,
            description: input.description,
            steps: { create: stepData },
          },
        }),
      ]);
      return { id: input.id };
    }

    const created = await this.prisma.client.workflow.create({
      data: {
        workspaceId,
        name: input.name,
        description: input.description,
        steps: { create: stepData },
      },
      select: { id: true },
    });
    return { id: created.id };
  }

  async remove(userId: string, workspaceId: string, workflowId: string) {
    await this.access.admin(userId, workspaceId);
    // Soft delete: runs reference the workflow for their history.
    const updated = await this.prisma.client.workflow.updateMany({
      where: { id: workflowId, workspaceId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (updated.count === 0) throw new NotFoundException("Workflow not found");
    return { ok: true };
  }

  /** Runs for one env, newest first — the history panel. */
  async runs(userId: string, workspaceId: string, envId: string) {
    await this.access.member(userId, workspaceId);
    const runs = await this.prisma.client.workflowRun.findMany({
      where: { envId },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: {
        workflow: { select: { name: true } },
        stepRuns: { orderBy: { position: "asc" }, select: { position: true, status: true } },
      },
    });
    return runs.map((r) => ({
      id: r.id,
      workflowName: r.workflow.name,
      status: r.status,
      currentStep: r.currentStep,
      steps: r.stepRuns,
      report: r.report,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
    }));
  }
}
