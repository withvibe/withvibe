import type * as k8s from "@kubernetes/client-node";

export interface WorkloadConfig {
  ns: string;
  envId: string;
  workspaceId: string;
  registry: string;
  storageClassName: string;
  workspacePvcSize: string;
  bedrockMode: boolean;
  bedrockRegion: string;
  irsaRoleArn?: string;
  codeServerImage: string;
  claudeRunnerImage: string;
  qaBrowserImage: string;
}

const PVC_NAME = "wv-workspace";
const SA_NAME = "wv-runner";

export async function ensureWorkloads(
  coreApi: k8s.CoreV1Api,
  appsApi: k8s.AppsV1Api,
  config: WorkloadConfig,
): Promise<void> {
  await ensurePvc(coreApi, config);
  await ensureDeployment(appsApi, config, "code-server", codeServerSpec(config));
  await ensureDeployment(appsApi, config, "claude-runner", claudeRunnerSpec(config));
  await ensureDeployment(appsApi, config, "qa-browser", qaBrowserSpec(config));
  await ensureService(coreApi, config);
}

function imageRef(registry: string, image: string): string {
  return registry ? `${registry}/${image}` : image;
}

const HARDENED_SECURITY: k8s.V1SecurityContext = {
  runAsNonRoot: true,
  allowPrivilegeEscalation: false,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

function codeServerSpec(config: WorkloadConfig): k8s.V1Container {
  return {
    name: "code-server",
    image: imageRef(config.registry, config.codeServerImage),
    ports: [{ containerPort: 8080, name: "http" }],
    env: [
      { name: "PASSWORD", value: "" },
    ],
    securityContext: { ...HARDENED_SECURITY, runAsUser: 1000, runAsGroup: 1000 },
    volumeMounts: [
      { name: "workspace", mountPath: "/home/coder/workspace" },
    ],
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "2", memory: "2Gi" },
    },
    readinessProbe: {
      httpGet: { path: "/healthz", port: "http" as unknown as number },
      initialDelaySeconds: 5,
      periodSeconds: 10,
    },
  };
}

function claudeRunnerSpec(config: WorkloadConfig): k8s.V1Container {
  const env: k8s.V1EnvVar[] = [
    { name: "WORKSPACE_DIR", value: "/workspace" },
  ];
  if (config.bedrockMode) {
    env.push(
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "1" },
      { name: "AWS_REGION", value: config.bedrockRegion },
    );
  }
  return {
    name: "claude-runner",
    image: imageRef(config.registry, config.claudeRunnerImage),
    env,
    securityContext: { ...HARDENED_SECURITY, runAsUser: 1500, runAsGroup: 1500 },
    volumeMounts: [
      { name: "workspace", mountPath: "/workspace" },
    ],
    resources: {
      requests: { cpu: "250m", memory: "512Mi" },
      limits: { cpu: "2", memory: "4Gi" },
    },
  };
}

function qaBrowserSpec(config: WorkloadConfig): k8s.V1Container {
  return {
    name: "qa-browser",
    image: imageRef(config.registry, config.qaBrowserImage),
    ports: [
      { containerPort: 9222, name: "cdp" },
      { containerPort: 7900, name: "vnc" },
    ],
    securityContext: { ...HARDENED_SECURITY, runAsUser: 1000, runAsGroup: 1000 },
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "1", memory: "2Gi" },
    },
    readinessProbe: {
      httpGet: { path: "/json/version", port: "cdp" as unknown as number },
      initialDelaySeconds: 5,
      periodSeconds: 10,
    },
  };
}

async function ensurePvc(
  coreApi: k8s.CoreV1Api,
  config: WorkloadConfig,
): Promise<void> {
  const body: k8s.V1PersistentVolumeClaim = {
    metadata: {
      name: PVC_NAME,
      namespace: config.ns,
      labels: { "withvibe.io/env-id": config.envId },
    },
    spec: {
      accessModes: ["ReadWriteMany"],
      storageClassName: config.storageClassName,
      resources: { requests: { storage: config.workspacePvcSize } },
    },
  };
  try {
    await coreApi.createNamespacedPersistentVolumeClaim({
      namespace: config.ns,
      body,
    });
  } catch (err: unknown) {
    if (!isConflict(err)) throw err;
  }
}

async function ensureDeployment(
  appsApi: k8s.AppsV1Api,
  config: WorkloadConfig,
  name: string,
  container: k8s.V1Container,
): Promise<void> {
  const body: k8s.V1Deployment = {
    metadata: {
      name,
      namespace: config.ns,
      labels: {
        app: name,
        "withvibe.io/env-id": config.envId,
      },
    },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels: { app: name } },
        spec: {
          serviceAccountName: SA_NAME,
          automountServiceAccountToken: false,
          volumes: [
            {
              name: "workspace",
              persistentVolumeClaim: { claimName: PVC_NAME },
            },
          ],
          containers: [container],
        },
      },
    },
  };
  try {
    await appsApi.createNamespacedDeployment({ namespace: config.ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await appsApi.patchNamespacedDeployment({
        name,
        namespace: config.ns,
        body,

      });
    } else {
      throw err;
    }
  }
}

async function ensureService(
  coreApi: k8s.CoreV1Api,
  config: WorkloadConfig,
): Promise<void> {
  const body: k8s.V1Service = {
    metadata: {
      name: "wv-preview",
      namespace: config.ns,
      labels: { "withvibe.io/env-id": config.envId },
    },
    spec: {
      selector: { app: "code-server" },
      ports: [
        { name: "http", port: 3000, targetPort: 3000 },
        { name: "code-server", port: 8080, targetPort: 8080 },
      ],
    },
  };
  try {
    await coreApi.createNamespacedService({ namespace: config.ns, body });
  } catch (err: unknown) {
    if (!isConflict(err)) throw err;
  }
}

function isConflict(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { statusCode?: number; response?: { statusCode?: number } };
    return e.statusCode === 409 || e.response?.statusCode === 409;
  }
  return false;
}
