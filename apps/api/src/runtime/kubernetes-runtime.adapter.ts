import { Injectable } from "@nestjs/common";
import * as k8s from "@kubernetes/client-node";
import type { ChildProcess } from "child_process";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import { PrismaService } from "../prisma/prisma.service";
import type {
  RuntimeAdapter,
  ListContainersResult,
  ServiceLogsOk,
  ServiceLogsFail,
  LogSubscriber,
} from "./runtime-adapter.interface";
import { envNamespace, ensureNamespace, deleteNamespace } from "./k8s/namespace-provisioner";
import { ensureRbac } from "./k8s/rbac-provisioner";
import { ensureNetworkPolicy } from "./k8s/network-policy-provisioner";
import { ensureQuota, DEFAULT_QUOTA } from "./k8s/quota-provisioner";
import { ensureWorkloads, type WorkloadConfig } from "./k8s/workload-provisioner";
import { ensureIngress, deleteIngress } from "./k8s/ingress-provisioner";

const ENV_TTL_SECONDS = parseInt(process.env.WV_ENV_TTL_SECONDS || "86400", 10);

@Injectable()
export class KubernetesRuntimeAdapter implements RuntimeAdapter {
  private readonly kc: k8s.KubeConfig;
  private readonly coreApi: k8s.CoreV1Api;
  private readonly appsApi: k8s.AppsV1Api;
  private readonly netApi: k8s.NetworkingV1Api;
  private readonly rbacApi: k8s.RbacAuthorizationV1Api;

  private readonly logBuffers = new Map<string, string[]>();
  private readonly logSubs = new Map<string, Set<LogSubscriber>>();

  constructor(
    @InjectPinoLogger(KubernetesRuntimeAdapter.name)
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
    this.appsApi = this.kc.makeApiClient(k8s.AppsV1Api);
    this.netApi = this.kc.makeApiClient(k8s.NetworkingV1Api);
    this.rbacApi = this.kc.makeApiClient(k8s.RbacAuthorizationV1Api);
  }

  composeProjectName(envId: string): string {
    return envNamespace(envId);
  }

  async startEnvironment(envId: string): Promise<void> {
    await this.setStatus(envId, "starting", { error: null });
    try {
      await this.provisionNamespace(envId);
      await this.setStatus(envId, "running", { error: null });
      this.pushLog(envId, "[k8s] environment provisioned and running\n");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error({ envId, err: msg }, "K8s startEnvironment failed");
      await this.setStatus(envId, "error", { error: msg });
    }
  }

  async stopEnvironment(
    envId: string,
    options?: { purgeVolumes?: boolean },
  ): Promise<void> {
    await this.setStatus(envId, "stopping", { error: null });
    try {
      const ns = envNamespace(envId);
      await deleteIngress(this.netApi, ns);
      await deleteNamespace(this.coreApi, ns);
      await this.setStatus(envId, "stopped", { ports: {} });
      this.pushLog(envId, "[k8s] namespace deleted, environment stopped\n");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error({ envId, err: msg }, "K8s stopEnvironment failed");
      await this.setStatus(envId, "error", { error: msg });
    }
  }

  async rebuildEnvironment(envId: string): Promise<void> {
    await this.setStatus(envId, "building", { error: null });
    try {
      const ns = envNamespace(envId);
      await deleteNamespace(this.coreApi, ns);
      // Wait for namespace to be fully gone before re-provisioning
      await this.waitForNamespaceDeletion(ns);
      await this.provisionNamespace(envId);
      await this.setStatus(envId, "running", { error: null });
      this.pushLog(envId, "[k8s] environment rebuilt\n");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error({ envId, err: msg }, "K8s rebuildEnvironment failed");
      await this.setStatus(envId, "error", { error: msg });
    }
  }

  async serviceAction(
    envId: string,
    service: string,
    action: "start" | "stop" | "restart" | "rebuild",
  ): Promise<void> {
    const ns = envNamespace(envId);
    try {
      if (action === "stop") {
        await this.appsApi.patchNamespacedDeployment({
          name: service,
          namespace: ns,
          body: { spec: { replicas: 0 } },

        });
      } else if (action === "start") {
        await this.appsApi.patchNamespacedDeployment({
          name: service,
          namespace: ns,
          body: { spec: { replicas: 1 } },

        });
      } else {
        // restart / rebuild: trigger a rollout by patching an annotation
        await this.appsApi.patchNamespacedDeployment({
          name: service,
          namespace: ns,
          body: {
            spec: {
              template: {
                metadata: {
                  annotations: {
                    "withvibe.io/restartedAt": new Date().toISOString(),
                  },
                },
              },
            },
          },

        });
      }
      this.pushLog(envId, `[k8s] ${action} ${service} done\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.pushLog(envId, `[k8s] ${action} ${service} failed: ${msg}\n`);
    }
  }

  async listEnvContainers(envId: string): Promise<ListContainersResult> {
    const ns = envNamespace(envId);
    try {
      const { items } = await this.coreApi.listNamespacedPod({ namespace: ns });
      const containers = (items ?? []).map((pod) => {
        const phase = pod.status?.phase ?? "Unknown";
        const cs = pod.status?.containerStatuses?.[0];
        const ready = cs?.ready ?? false;
        return {
          id: pod.metadata?.uid ?? "",
          name: pod.metadata?.name ?? "",
          service: pod.metadata?.labels?.["app"] ?? pod.metadata?.name ?? "",
          status: phase,
          image: cs?.image ?? "",
          health: ready
            ? ("healthy" as const)
            : phase === "Running"
              ? ("starting" as const)
              : ("none" as const),
        };
      });
      const serviceReady =
        containers.length > 0 && containers.every((c) => c.health === "healthy");
      return { containers, serviceReady };
    } catch {
      return { containers: [], serviceReady: false };
    }
  }

  async getServiceLogs(
    envId: string,
    service: string,
    tail: number,
  ): Promise<ServiceLogsOk | ServiceLogsFail> {
    const ns = envNamespace(envId);
    try {
      const { items } = await this.coreApi.listNamespacedPod({
        namespace: ns,
        labelSelector: `app=${service}`,
      });
      if (!items || items.length === 0) {
        return {
          ok: false,
          error: `No pods found for service "${service}" in namespace ${ns}`,
          knownServices: [],
        };
      }
      const pod = items[0];
      const podName = pod.metadata?.name ?? "";
      const log = await this.coreApi.readNamespacedPodLog({
        name: podName,
        namespace: ns,
        tailLines: tail,
      });
      return {
        ok: true,
        text: typeof log === "string" ? log : String(log),
        service,
        containerIds: [pod.metadata?.uid ?? ""],
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        knownServices: [],
      };
    }
  }

  subscribeLogs(envId: string, onChunk: LogSubscriber): () => void {
    const buf = this.logBuffers.get(envId) || [];
    for (const c of buf) onChunk(c);
    const subs = this.logSubs.get(envId) || new Set();
    subs.add(onChunk);
    this.logSubs.set(envId, subs);
    return () => {
      subs.delete(onChunk);
      if (subs.size === 0) this.logSubs.delete(envId);
    };
  }

  clearLogBuffer(envId: string): void {
    this.logBuffers.delete(envId);
  }

  getLogBufferSnapshot(envId: string, maxChars = 8000): string {
    const joined = (this.logBuffers.get(envId) || []).join("");
    if (joined.length <= maxChars) return joined;
    return joined.slice(joined.length - maxChars);
  }

  async spawnLogProcess(
    envId: string,
  ): Promise<{ child: ChildProcess } | { error: string }> {
    // K8s log streaming would use the Watch API; for now return an error
    // that the caller can handle gracefully.
    return { error: "Log streaming not yet implemented for Kubernetes runtime" };
  }

  // --- private ---

  private async provisionNamespace(envId: string): Promise<void> {
    const env = await this.prisma.client.env.findUnique({
      where: { id: envId },
      include: {
        workspace: {
          select: {
            id: true,
            containerRegistry: true,
            containerRegistryRegion: true,
          },
        },
      },
    });
    if (!env) throw new Error(`Env ${envId} not found`);

    const ns = envNamespace(envId);
    const expiresAt = Math.floor(Date.now() / 1000) + ENV_TTL_SECONDS;

    this.pushLog(envId, `[k8s] provisioning namespace ${ns}\n`);
    await ensureNamespace(this.coreApi, ns, {
      workspaceId: env.workspaceId,
      envId,
      expiresAtUnix: expiresAt,
    });

    this.pushLog(envId, `[k8s] setting up RBAC\n`);
    const irsaRoleArn = process.env.WV_IRSA_ROLE_ARN;
    await ensureRbac(this.coreApi, this.rbacApi, ns, irsaRoleArn);

    this.pushLog(envId, `[k8s] applying network policies\n`);
    await ensureNetworkPolicy(this.netApi, ns, {
      ingressControllerNamespace: process.env.WV_INGRESS_NS || "ingress-nginx",
      apiNamespace: process.env.WV_API_NS || "withvibe-system",
      previewPorts: [3000, 8080],
    });

    this.pushLog(envId, `[k8s] applying resource quotas\n`);
    await ensureQuota(this.coreApi, ns, DEFAULT_QUOTA);

    this.pushLog(envId, `[k8s] deploying workloads\n`);
    const registry = env.workspace.containerRegistry || process.env.WV_CONTAINER_REGISTRY || "";
    const workloadConfig: WorkloadConfig = {
      ns,
      envId,
      workspaceId: env.workspaceId,
      registry,
      storageClassName: process.env.WV_STORAGE_CLASS || "efs-sc",
      workspacePvcSize: process.env.WV_PVC_SIZE || "20Gi",
      bedrockMode: process.env.CLAUDE_CODE_USE_BEDROCK === "1",
      bedrockRegion: env.workspace.containerRegistryRegion || process.env.AWS_REGION || "us-east-1",
      irsaRoleArn,
      codeServerImage: process.env.CODE_SERVER_IMAGE || "withvibe-code-server:latest",
      claudeRunnerImage: process.env.CLAUDE_RUNNER_IMAGE || "withvibe-claude-runner:latest",
      qaBrowserImage: process.env.QA_BROWSER_IMAGE || "withvibe-qa-browser:latest",
    };
    await ensureWorkloads(this.coreApi, this.appsApi, workloadConfig);

    // Dynamic preview ingress (if preview domain is configured)
    const previewDomain = process.env.WV_PREVIEW_DOMAIN;
    if (previewDomain) {
      this.pushLog(envId, `[k8s] creating preview ingress\n`);
      const envSlug = envId.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20);
      await ensureIngress(this.netApi, {
        ns,
        envSlug,
        previewDomain,
        ingressClassName: process.env.WV_INGRESS_CLASS || "nginx",
        tlsSecretName: process.env.WV_TLS_SECRET || undefined,
      });
    }
  }

  private async waitForNamespaceDeletion(
    ns: string,
    timeoutMs = 60_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.coreApi.readNamespace({ name: ns });
        await new Promise((r) => setTimeout(r, 2000));
      } catch {
        return; // 404 = gone
      }
    }
    this.logger.warn({ ns }, "Namespace deletion timed out");
  }

  private pushLog(envId: string, chunk: string): void {
    if (!chunk) return;
    const buf = this.logBuffers.get(envId) || [];
    buf.push(chunk);
    while (buf.length > 500) buf.shift();
    this.logBuffers.set(envId, buf);
    const subs = this.logSubs.get(envId);
    if (subs) for (const s of subs) s(chunk);
  }

  private async setStatus(
    envId: string,
    status: string,
    extra: { error?: string | null; ports?: Record<string, number> } = {},
  ): Promise<void> {
    await this.prisma.client.env.update({
      where: { id: envId },
      data: {
        containerStatus: status,
        lastContainerAt: new Date(),
        ...(extra.error !== undefined && { containerError: extra.error }),
        ...(extra.ports !== undefined && {
          containerPorts: JSON.parse(JSON.stringify(extra.ports)),
        }),
      },
    });
  }
}
