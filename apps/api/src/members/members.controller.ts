import { Body, Controller, Delete, Get, Param, Patch, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { MembersService, WORKSPACE_ROLES } from "./members.service";

const setRoleSchema = z.object({ role: z.enum(WORKSPACE_ROLES) });
type SetRoleDto = z.infer<typeof setRoleSchema>;

@Controller("workspaces/:workspaceId/members")
@UseGuards(JwtAuthGuard)
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string) {
    return this.members.list(user.id, workspaceId);
  }

  @Patch(":memberId")
  setRole(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("memberId") memberId: string,
    @Body(new ZodValidationPipe(setRoleSchema)) body: SetRoleDto
  ) {
    return this.members.setRole(user.id, workspaceId, memberId, body.role);
  }

  @Delete(":memberId")
  remove(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("memberId") memberId: string
  ) {
    return this.members.remove(user.id, workspaceId, memberId);
  }
}
