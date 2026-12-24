import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import {
  createSessionSchema,
  renameSessionSchema,
  type CreateSessionDto,
  type RenameSessionDto,
  setModeSchema,
  type SetModeDto,
} from "./dto/chat.dto";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { SessionsService } from "./sessions.service";

@Controller("workspaces/:workspaceId/envs/:envId/sessions")
@UseGuards(JwtAuthGuard)
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string, @Param("envId") envId: string) {
    return this.sessions.list(user.id, workspaceId, envId);
  }

  @Post()
  @HttpCode(201)
  create(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(createSessionSchema)) dto: CreateSessionDto
  ) {
    return this.sessions.create(user.id, workspaceId, envId, dto);
  }

  @Patch(":sessionId")
  rename(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("sessionId") sessionId: string,
    @Body(new ZodValidationPipe(renameSessionSchema)) dto: RenameSessionDto
  ) {
    return this.sessions.rename(user.id, workspaceId, envId, sessionId, dto);
  }

  @Patch(":sessionId/mode")
  setMode(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("sessionId") sessionId: string,
    @Body(new ZodValidationPipe(setModeSchema)) dto: SetModeDto
  ) {
    return this.sessions.setMode(user.id, workspaceId, envId, sessionId, dto.mode);
  }

  @Delete(":sessionId")
  delete(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("sessionId") sessionId: string
  ) {
    return this.sessions.delete(user.id, workspaceId, envId, sessionId);
  }
}
