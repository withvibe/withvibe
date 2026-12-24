import { Body, Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { CurrentUser } from "../auth/current-user.decorator";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import type { AuthUser } from "../auth/jwt.strategy";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { PluginsService } from "./plugins.service";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { togglePluginSchema, type TogglePluginDto } from "./dto/plugin.dto";

@Controller("workspaces/:workspaceId/envs/:envId/plugins")
@UseGuards(JwtAuthGuard)
export class PluginsController {
  constructor(
    private readonly plugins: PluginsService,
    private readonly access: WorkspaceAccessService
  ) {}

  @Get()
  async list(@Param("workspaceId") workspaceId: string, @Param("envId") envId: string, @CurrentUser() user: AuthUser) {
    await this.access.member(user.id, workspaceId);
    const plugins = await this.plugins.listForEnv(envId, workspaceId);
    return { plugins };
  }

  @Post(":pluginId/start")
  async start(
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("pluginId") pluginId: string,
    @CurrentUser() user: AuthUser
  ) {
    await this.access.member(user.id, workspaceId);
    return this.plugins.start(envId, pluginId, workspaceId);
  }

  @Post(":pluginId/stop")
  async stop(
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("pluginId") pluginId: string,
    @CurrentUser() user: AuthUser
  ) {
    await this.access.member(user.id, workspaceId);
    return this.plugins.stopForEnvPage(pluginId, envId, workspaceId);
  }

  // ── per-env enable/disable (manage dialog) ────────────────────────────

  @Get("prefs")
  async listPrefs(
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @CurrentUser() user: AuthUser
  ) {
    await this.access.member(user.id, workspaceId);
    const prefs = await this.plugins.listPrefsForEnv(envId, workspaceId);
    return { prefs };
  }

  @Post(":pluginId/prefs")
  async setPref(
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Param("pluginId") pluginId: string,
    @Body(new ZodValidationPipe(togglePluginSchema)) dto: TogglePluginDto,
    @CurrentUser() user: AuthUser
  ) {
    await this.access.member(user.id, workspaceId);
    return this.plugins.setEnabledForEnv(envId, workspaceId, pluginId, dto.enabled);
  }
}
