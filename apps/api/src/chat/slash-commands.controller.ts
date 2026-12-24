import { Controller, Get, Param, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { SlashCommandsService } from "./slash-commands.service";

@Controller("workspaces/:workspaceId/envs/:envId/commands")
@UseGuards(JwtAuthGuard)
export class SlashCommandsController {
  constructor(private readonly commands: SlashCommandsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Param("workspaceId") workspaceId: string, @Param("envId") envId: string) {
    return this.commands.list(user.id, workspaceId, envId);
  }
}
