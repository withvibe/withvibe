import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { RunTaskCommand } from "@aws-sdk/client-ecs";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../../prisma/prisma.service";
import { AwsClientsService } from "../fargate/aws-clients.service";
import { deploymentId } from "../fargate/deployment-id";
import { LaunchJournal, reliableLifecycleEnabled } from "./launch-journal";
import { LifecycleInbox } from "./lifecycle-inbox";

@Injectable()
export class ReliableLifecycleService implements OnApplicationBootstrap, OnModuleDestroy {
  readonly journal: LaunchJournal;
  readonly inbox: LifecycleInbox;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  get enabled() {
    return reliableLifecycleEnabled();
  }

  constructor(
    prisma: PrismaService,
    aws: AwsClientsService,
    @InjectPinoLogger(ReliableLifecycleService.name) private readonly logger: PinoLogger
  ) {
    this.journal = new LaunchJournal(
      prisma.client,
      async (identity, input) => {
        const { ecs } = aws.clientsFor(identity);
        return ecs.send(new RunTaskCommand(input));
      },
      deploymentId()
    );
    this.inbox = new LifecycleInbox(prisma.client, deploymentId());
  }

  onApplicationBootstrap() {
    if (process.env.COMPUTE_RELIABLE_LIFECYCLE_ENABLED === "true") {
      if (
        !this.enabled ||
        deploymentId() === "unknown" ||
        Buffer.byteLength(process.env.COMPUTE_LIFECYCLE_RELAY_SECRET ?? "") < 32
      ) {
        throw new Error(
          "Reliable lifecycle requires observations, stable deployment identity and an operator relay secret of at least 32 bytes"
        );
      }
    }
    if (!this.enabled) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 5_000);
    this.timer.unref?.();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  private async tick() {
    if (this.ticking || !this.enabled) return;
    this.ticking = true;
    try {
      for (let i = 0; i < 100 && (await this.inbox.processOne()); i++) {
        /* bounded drain */
      }
      await this.journal.recover();
    } catch {
      this.logger.error("[lifecycle] recovery failed; durable journal/inbox retained for retry");
    } finally {
      this.ticking = false;
    }
  }
}
