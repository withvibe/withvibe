import { BadRequestException, Controller, Get, Param, Query, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../../auth/jwt-auth.guard";
import { CurrentUser } from "../../auth/current-user.decorator";
import type { AuthUser } from "../../auth/jwt.strategy";
import { WorkspaceAccessService } from "../../common/workspace-access.service";
import { PrismaService } from "../../prisma/prisma.service";
import { ComputeRuntimeService } from "./compute-runtime.service";
import { runtimeInPeriod } from "./runtime-observation";

/** Admin diagnostics; deliberately has no payment or invoice semantics. */
@Controller("workspaces/:workspaceId/compute/runtime")
@UseGuards(JwtAuthGuard)
export class ComputeRuntimeController {
  constructor(
    private readonly access: WorkspaceAccessService,
    private readonly prisma: PrismaService,
    private readonly runtime: ComputeRuntimeService
  ) {}

  @Get()
  async list(
    @CurrentUser() user: AuthUser,
    @Param("workspaceId") workspaceId: string,
    @Query("month") month?: string,
    @Query("cursor") cursor?: string
  ) {
    await this.access.admin(user.id, workspaceId);
    const asOf = new Date();
    const selectedMonth = month ?? asOf.toISOString().slice(0, 7);
    if (
      typeof selectedMonth !== "string" ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(selectedMonth) ||
      selectedMonth.startsWith("0000")
    ) {
      throw new BadRequestException("month must be YYYY-MM (UTC)");
    }
    if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 2048)) {
      throw new BadRequestException("Invalid runtime cursor");
    }
    const periodStart = new Date(`${selectedMonth}-01T00:00:00.000Z`);
    const periodEnd = new Date(periodStart);
    periodEnd.setUTCMonth(periodEnd.getUTCMonth() + 1);
    const base = { enabled: this.runtime.enabled, periodStart, periodEnd, asOf, billingEnabled: false };
    if (!this.runtime.enabled) return { ...base, tasks: [], nextCursor: null };
    const rows = await this.prisma.client.computeRuntimeObservation.findMany({
      where: {
        workspaceId,
        ...(cursor ? { taskArn: { gt: cursor } } : {}),
        // Include incomplete facts for review, even failed starts.
        AND: [
          { OR: [{ startedAt: { lt: periodEnd } }, { startedAt: null, firstObservedAt: { lt: periodEnd } }] },
          { OR: [{ stoppedAt: { gt: periodStart } }, { stoppedAt: null }] },
        ],
      },
      orderBy: { taskArn: "asc" },
      take: 101,
    });
    const page = rows.slice(0, 100);
    return {
      ...base,
      tasks: page.map((row) => ({
        taskArn: row.taskArn,
        envId: row.envId,
        destination: row.destination,
        cpu: row.cpu,
        memoryMiB: row.memory,
        startedAt: row.startedAt,
        stoppedAt: row.stoppedAt,
        lastObservedAt: row.lastObservedAt,
        lastVerifiedAt: row.lastVerifiedAt,
        ...runtimeInPeriod({ ...row, periodStart, periodEnd, asOf }),
        // BYOC is never billable by WithVibe; no rate is selected for managed yet.
        withvibeComputeCharge: row.destination === "byoc" ? "0" : null,
      })),
      nextCursor: rows.length > 100 ? page[page.length - 1].taskArn : null,
    };
  }
}
