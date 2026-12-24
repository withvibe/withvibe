import { Body, Controller, Get, HttpException, NotFoundException, Param, Post, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { sidecarActionSchema, type SidecarActionDto } from "./dto/docker.dto";
import { CurrentUser } from "../auth/current-user.decorator";
import type { AuthUser } from "../auth/jwt.strategy";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspaceAccessService } from "../common/workspace-access.service";
import { SaasModeService } from "../common/saas-mode.service";
import { BrowserSidecarService } from "./browser-sidecar.service";

@Controller("workspaces/:workspaceId/envs/:envId/qa-browser")
@UseGuards(JwtAuthGuard)
export class BrowserSidecarController {
  constructor(
    private readonly sidecar: BrowserSidecarService,
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly saas: SaasModeService
  ) {}

  // GET — read-only status. The frontend "QA Browser" tab polls this to
  // decide whether to render the iframe or a "not yet running" placeholder.
  @Get()
  async status(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string
  ) {
    await this.assertEnv(user.id, workspaceId, envId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: {
        qaBrowserStatus: true,
        qaBrowserCdpPort: true,
        qaBrowserVncPort: true,
        qaBrowserError: true,
        qaBrowserContainerId: true,
      },
    });
    return {
      status: env?.qaBrowserStatus ?? "stopped",
      port: env?.qaBrowserVncPort ?? null,
      // Same-origin path to our custom noVNC viewer (served + WS-relayed by
      // QaViewHttpProxy / QaViewGateway). Relative so it works on any host —
      // the old hardcoded http://127.0.0.1:<port> pointed at the *browser's*
      // own loopback, which is why it failed on remote deploys.
      //
      // The sidecar id rides along in the query string. The viewer ignores it;
      // the panel uses it to tell one sidecar from the next, so a restart
      // remounts the iframe instead of leaving a dead one on screen saying
      // "connection lost" under a header that still reads "running".
      viewerUrl: viewerUrlFor(envId, env?.qaBrowserStatus, env?.qaBrowserContainerId),
      sidecarId: env?.qaBrowserContainerId?.slice(0, 12) ?? null,
      error: env?.qaBrowserError ?? null,
    };
  }

  @Post()
  async action(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Param("envId") envId: string,
    @Body(new ZodValidationPipe(sidecarActionSchema)) dto: SidecarActionDto
  ) {
    const env = await this.assertEnv(user.id, workspaceId, envId);
    const action = dto.action;

    // `stop` stays open in every mode so an already-running sidecar can always
    // be cleaned up; only starting a new one is gated.
    if (action === "stop") {
      await this.sidecar.stop(envId);
      return { ok: true };
    }

    this.saas.assertHostSidecarAllowed({
      workspaceId,
      computeTarget: env.computeTarget,
      sidecar: "The QA browser",
    });
    const result = await this.sidecar.start(envId);
    if (!result.ok) {
      throw new HttpException(result.error, 409);
    }
    return {
      ok: true,
      port: result.vncPort,
      viewerUrl: `/api/qa-browser/view/${envId}`,
    };
  }

  private async assertEnv(userId: string, workspaceId: string, envId: string) {
    await this.access.member(userId, workspaceId);
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { workspaceId: true, deletedAt: true, computeTarget: true },
    });
    if (!env || env.workspaceId !== workspaceId || env.deletedAt) {
      throw new NotFoundException("Env not found");
    }
    return env;
  }
}

/**
 * The viewer path for a running sidecar, stamped with which sidecar it is.
 *
 * The path alone is constant per env, so React re-renders the same `src` and
 * never reloads the iframe — a sidecar that restarted left the viewer showing
 * "connection lost" indefinitely while the panel header still said "running".
 * The suffix changes when the container does, which is what forces the reload.
 */
function viewerUrlFor(
  envId: string,
  status: string | null | undefined,
  containerId: string | null | undefined
): string | null {
  if (status !== "running") return null;
  const base = `/api/qa-browser/view/${envId}`;
  return containerId ? `${base}?s=${containerId.slice(0, 12)}` : base;
}
