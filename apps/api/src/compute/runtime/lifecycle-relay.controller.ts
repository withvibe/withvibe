import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { ReliableLifecycleService } from "./reliable-lifecycle.service";
import { authenticateRelay, parseLifecycleEvent } from "./lifecycle-event";
import { digest } from "./lifecycle-event";
import { PrismaService } from "../../prisma/prisma.service";
import { deploymentId } from "../fargate/deployment-id";

/** Internal operator relay only; no browser proxy or user-token access. */
@Controller("internal/compute/lifecycle-events")
export class LifecycleRelayController {
  constructor(
    private readonly lifecycle: ReliableLifecycleService,
    private readonly prisma: PrismaService
  ) {}
  @Post("probe")
  @HttpCode(202)
  async probe(@Body() body: unknown) {
    if (
      !this.lifecycle.enabled ||
      process.env.SAAS_MODE !== "true" ||
      process.env.CLOUD_MANAGED_COMPUTE_ENABLED !== "true"
    )
      throw new NotFoundException();
    let payload: string;
    try {
      payload = authenticateRelay(body, process.env.COMPUTE_LIFECYCLE_RELAY_SECRET);
    } catch {
      throw new UnauthorizedException("Invalid lifecycle probe authentication");
    }
    let event: { id: string; account: string; region: string; detail: { clusterArn: string } };
    try {
      const candidate = JSON.parse(payload);
      const operator = JSON.parse(process.env.MANAGED_FARGATE_CONNECTION_JSON ?? "null");
      if (
        !operator ||
        candidate.source !== "withvibe.lifecycle.probe" ||
        candidate["detail-type"] !== "WithVibe Lifecycle Transport Probe" ||
        typeof candidate.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.id) ||
        candidate.account !== operator.accountId ||
        candidate.region !== operator.region ||
        candidate.detail?.clusterArn !== operator.clusterArn
      )
        throw new Error();
      event = candidate;
    } catch {
      throw new BadRequestException("Invalid lifecycle transport probe identity");
    }
    const payloadHash = digest(payload);
    await this.prisma.client.computeLifecycleTransportProbe.createMany({
      skipDuplicates: true,
      data: {
        id: event.id,
        payloadHash,
        deploymentId: deploymentId(),
        accountId: event.account,
        region: event.region,
        clusterArn: event.detail.clusterArn,
      },
    });
    const row = await this.prisma.client.computeLifecycleTransportProbe.findUniqueOrThrow({ where: { id: event.id } });
    if (row.payloadHash !== payloadHash) throw new BadRequestException("Probe identity reused with different payload");
    return { id: row.id, durable: true, runtimeEvidence: false };
  }
  @Post()
  @HttpCode(202)
  async receive(@Body() body: unknown) {
    if (!this.lifecycle.enabled) throw new NotFoundException();
    let payload: string;
    try {
      payload = authenticateRelay(body, process.env.COMPUTE_LIFECYCLE_RELAY_SECRET);
    } catch {
      throw new UnauthorizedException("Invalid lifecycle relay authentication");
    }
    try {
      parseLifecycleEvent(payload);
    } catch {
      throw new BadRequestException("Invalid ECS lifecycle event");
    }
    // DB failures propagate non-2xx so the relay must retry. A 202 means the
    // validated payload is durably retained, not that it is billable/processed.
    return this.lifecycle.inbox.ingest(payload);
  }
}
