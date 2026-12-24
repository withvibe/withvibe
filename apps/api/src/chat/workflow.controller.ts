import { Body, Controller, Delete, Get, Param, Post, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { WorkflowCrudService } from "./workflow-crud.service";
import { WorkflowService } from "./workflow.service";

const saveWorkflowSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().trim().max(1000).nullable().optional().default(null),
  steps: z
    .array(
      z.object({
        name: z.string().trim().max(120).default(""),
        agentId: z.string().nullable().default(null),
        instructions: z.string().trim().min(1, "Each step needs instructions").max(20_000),
      })
    )
    .min(1, "A workflow needs at least one step")
    .max(20, "Keep it to 20 steps"),
});
type SaveWorkflowDto = z.infer<typeof saveWorkflowSchema>;

const startRunSchema = z.object({
  envId: z.string(),
  sessionId: z.string().nullable().optional().default(null),
});
type StartRunDto = z.infer<typeof startRunSchema>;

@Controller("workspaces/:workspaceId/workflows")
@UseGuards(JwtAuthGuard)
export class WorkflowController {
  constructor(
    private readonly crud: WorkflowCrudService,
    private readonly workflows: WorkflowService
  ) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    return this.crud.list(user.id, workspaceId);
  }

  @Post()
  save(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Body(new ZodValidationPipe(saveWorkflowSchema)) dto: SaveWorkflowDto
  ) {
    return this.crud.save(user.id, workspaceId, {
      id: dto.id,
      name: dto.name,
      description: dto.description ?? null,
      steps: dto.steps,
    });
  }

  @Delete(":workflowId")
  remove(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("workflowId") workflowId: string
  ) {
    return this.crud.remove(user.id, workspaceId, workflowId);
  }

  @Post(":workflowId/run")
  async run(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("workflowId") workflowId: string,
    @Body(new ZodValidationPipe(startRunSchema)) dto: StartRunDto
  ) {
    return this.workflows.start({
      workflowId,
      workspaceId,
      envId: dto.envId,
      userId: user.id,
      triggerSessionId: dto.sessionId ?? null,
    });
  }
}

/**
 * Run history lives on its own path. Under /workflows it would have been
 * `/workflows/runs/:envId`, which the `:workflowId` route matches first —
 * and in the web proxy, Next's `[workflowId]` segment matches the literal
 * "runs" just as happily.
 */
@Controller("workspaces/:workspaceId/workflow-runs")
@UseGuards(JwtAuthGuard)
export class WorkflowRunsController {
  constructor(private readonly crud: WorkflowCrudService) {}

  @Get(":envId")
  runs(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string, @Param("envId") envId: string) {
    return this.crud.runs(user.id, workspaceId, envId);
  }
}
