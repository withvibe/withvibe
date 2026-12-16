import { Injectable, OnModuleInit } from "@nestjs/common";
import * as k8s from "@kubernetes/client-node";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../../prisma/prisma.service";
import { ENV_NS_PREFIX } from "./namespace-provisioner";

const REAP_INTERVAL_MS = parseInt(
  process.env.WV_TTL_REAP_INTERVAL_MS || "300000",
  10,
);

@Injectable()
export class TtlReaperService implements OnModuleInit {
  private readonly kc: k8s.KubeConfig;
  private readonly coreApi: k8s.CoreV1Api;

  constructor(
    @InjectPinoLogger(TtlReaperService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
  ) {
    this.kc = new k8s.KubeConfig();
    try {
      this.kc.loadFromCluster();
    } catch {
      this.kc.loadFromDefault();
    }
    this.coreApi = this.kc.makeApiClient(k8s.CoreV1Api);
  }

  onModuleInit(): void {
    this.logger.info(
      `TTL reaper starting (interval: ${REAP_INTERVAL_MS}ms)`,
    );
    setInterval(() => void this.reap(), REAP_INTERVAL_MS);
  }

  private async reap(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    try {
      const { items } = await this.coreApi.listNamespace({
        labelSelector: "withvibe.io/managed-by=withvibe",
      });
      for (const ns of items ?? []) {
        const name = ns.metadata?.name;
        if (!name?.startsWith(ENV_NS_PREFIX)) continue;

        const expiresStr = ns.metadata?.labels?.["withvibe.io/expires-at"];
        if (!expiresStr) continue;
        const expiresAt = parseInt(expiresStr, 10);
        if (isNaN(expiresAt) || expiresAt > now) continue;

        const envId = ns.metadata?.labels?.["withvibe.io/env-id"];
        this.logger.info(
          { ns: name, envId, expiresAt },
          "TTL expired, deleting namespace",
        );

        try {
          await this.coreApi.deleteNamespace({ name });
          if (envId) {
            await this.prisma.client.env.updateMany({
              where: { id: envId, containerStatus: { not: "stopped" } },
              data: {
                containerStatus: "stopped",
                containerError: "TTL expired — namespace reaped",
                lastContainerAt: new Date(),
              },
            });
          }
        } catch (err) {
          this.logger.error(
            { ns: name, err: err instanceof Error ? err.message : String(err) },
            "Failed to reap expired namespace",
          );
        }
      }
    } catch (err) {
      this.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        "TTL reaper cycle failed",
      );
    }
  }
}
