import type * as k8s from "@kubernetes/client-node";

const QUOTA_NAME = "wv-env-quota";
const LIMIT_RANGE_NAME = "wv-env-limits";

export interface QuotaConfig {
  maxCpu: string;
  maxMemory: string;
  maxPods: number;
  defaultCpuRequest: string;
  defaultCpuLimit: string;
  defaultMemoryRequest: string;
  defaultMemoryLimit: string;
}

export const DEFAULT_QUOTA: QuotaConfig = {
  maxCpu: "8",
  maxMemory: "16Gi",
  maxPods: 20,
  defaultCpuRequest: "100m",
  defaultCpuLimit: "1",
  defaultMemoryRequest: "128Mi",
  defaultMemoryLimit: "1Gi",
};

export async function ensureQuota(
  coreApi: k8s.CoreV1Api,
  ns: string,
  config: QuotaConfig = DEFAULT_QUOTA,
): Promise<void> {
  const quota: k8s.V1ResourceQuota = {
    metadata: { name: QUOTA_NAME, namespace: ns },
    spec: {
      hard: {
        "requests.cpu": config.maxCpu,
        "requests.memory": config.maxMemory,
        "limits.cpu": config.maxCpu,
        "limits.memory": config.maxMemory,
        pods: String(config.maxPods),
      },
    },
  };
  try {
    await coreApi.createNamespacedResourceQuota({ namespace: ns, body: quota });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await coreApi.patchNamespacedResourceQuota({
        name: QUOTA_NAME,
        namespace: ns,
        body: quota,

      });
    } else {
      throw err;
    }
  }

  const limitRange: k8s.V1LimitRange = {
    metadata: { name: LIMIT_RANGE_NAME, namespace: ns },
    spec: {
      limits: [
        {
          type: "Container",
          _default: {
            cpu: config.defaultCpuLimit,
            memory: config.defaultMemoryLimit,
          },
          defaultRequest: {
            cpu: config.defaultCpuRequest,
            memory: config.defaultMemoryRequest,
          },
        },
      ],
    },
  };
  try {
    await coreApi.createNamespacedLimitRange({ namespace: ns, body: limitRange });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await coreApi.patchNamespacedLimitRange({
        name: LIMIT_RANGE_NAME,
        namespace: ns,
        body: limitRange,

      });
    } else {
      throw err;
    }
  }
}

function isConflict(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { statusCode?: number; response?: { statusCode?: number } };
    return e.statusCode === 409 || e.response?.statusCode === 409;
  }
  return false;
}
