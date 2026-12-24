import { Injectable, NotFoundException } from "@nestjs/common";
import type { ComputeTarget } from "@withvibe/db";
import { PrismaService } from "../prisma/prisma.service";
import { LocalDockerDriver } from "./local-docker.driver";
import { FargateDriver } from "./fargate/fargate.driver";
import type { EnvComputeDriver, EnvSandboxExec } from "./env-compute-driver";

/**
 * Resolves an env to the compute driver that runs it. `Env.computeTarget` is
 * fixed at creation, so the driver for a given env never changes.
 *
 * A target present in the ComputeTarget enum but with no registered driver
 * fails loudly here — creation refuses such envs up front (EnvsService), so
 * hitting this error means a gap between the two lists.
 */
@Injectable()
export class EnvComputeService {
  private readonly drivers = new Map<ComputeTarget, EnvComputeDriver>();

  constructor(
    private readonly prisma: PrismaService,
    local: LocalDockerDriver,
    fargate: FargateDriver
  ) {
    this.register(local);
    this.register(fargate);
  }

  register(driver: EnvComputeDriver): void {
    this.drivers.set(driver.target, driver);
  }

  async driverFor(envId: string): Promise<EnvComputeDriver> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      select: { computeTarget: true },
    });
    if (!env) throw new NotFoundException(`Env ${envId} not found`);
    const driver = this.drivers.get(env.computeTarget);
    if (!driver) {
      throw new Error(`No compute driver registered for target "${env.computeTarget}" (env ${envId})`);
    }
    return driver;
  }

  /**
   * The env's sandbox-exec port, or null when its repos live on the host
   * filesystem. Lets callers (git, chat) run in-sandbox commands without
   * importing any driver's internals or re-deriving the compute target.
   */
  async sandboxExecFor(envId: string): Promise<EnvSandboxExec | null> {
    const driver = await this.driverFor(envId);
    return driver.sandboxExec;
  }

  /**
   * Mark the env as in use, right now. Drives the Fargate idle reaper (see
   * FargateReaperService), which bills per second and so can't rely on a user
   * remembering to stop a sandbox. Call it from user-initiated work on the
   * env — a chat turn, a terminal session, a lifecycle action — NOT from
   * polling reads, or an open browser tab would keep a sandbox alive forever.
   *
   * Best-effort: a failed touch must never break the action it accompanies.
   */
  async touchActivity(envId: string): Promise<void> {
    await this.prisma.client.env
      .update({
        where: { id: envId },
        data: { lastActivityAt: new Date() },
      })
      .catch(() => undefined);
  }
}
