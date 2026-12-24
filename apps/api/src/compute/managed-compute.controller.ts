import { Controller, Get, Inject, NotFoundException, Optional, Param, Post, Query, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { MANAGED_FARGATE_ADMISSION, type ManagedFargateAdmission } from "./fargate/managed-fargate-admission";

/** Neutral optional seam: OSS has no commercial provider and returns 404. */
@Controller("workspaces/:workspaceId/compute/managed")
@UseGuards(JwtAuthGuard)
export class ManagedComputeController {
  constructor(
    private readonly access: WorkspaceAccessService,
    @Optional() @Inject(MANAGED_FARGATE_ADMISSION) private readonly managed?: ManagedFargateAdmission
  ) {}
  @Get()
  async options(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    await this.access.member(user.id, workspaceId);
    if (!this.managed) throw new NotFoundException();
    return this.managed.optionsFor(workspaceId);
  }
  @Get("usage")
  async usage(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Query("envId") envId?: string
  ) {
    await this.access.member(user.id, workspaceId);
    if (!this.managed) throw new NotFoundException();
    return this.managed.usage(workspaceId, envId);
  }
  @Post("verify")
  async verify(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    await this.access.admin(user.id, workspaceId);
    if (!this.managed) throw new NotFoundException();
    return this.managed.verifyOperator(workspaceId);
  }
}
