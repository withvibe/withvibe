import type * as k8s from "@kubernetes/client-node";

export const ENV_NS_PREFIX = "wv-env-";

export function envNamespace(envId: string): string {
  return `${ENV_NS_PREFIX}${envId.toLowerCase().replace(/[^a-z0-9-]/g, "")}`;
}

export interface NamespaceLabels {
  workspaceId: string;
  envId: string;
  expiresAtUnix: number;
}

export async function ensureNamespace(
  coreApi: k8s.CoreV1Api,
  ns: string,
  labels: NamespaceLabels,
): Promise<void> {
  const body: k8s.V1Namespace = {
    metadata: {
      name: ns,
      labels: {
        "withvibe.io/managed-by": "withvibe",
        "withvibe.io/workspace-id": labels.workspaceId,
        "withvibe.io/env-id": labels.envId,
        "withvibe.io/expires-at": String(labels.expiresAtUnix),
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/warn": "restricted",
        "pod-security.kubernetes.io/audit": "restricted",
      },
    },
  };
  try {
    await coreApi.createNamespace({ body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await coreApi.patchNamespace({
        name: ns,
        body,

      });
    } else {
      throw err;
    }
  }
}

export async function deleteNamespace(
  coreApi: k8s.CoreV1Api,
  ns: string,
): Promise<void> {
  try {
    await coreApi.deleteNamespace({ name: ns });
  } catch (err: unknown) {
    if (!isNotFound(err)) throw err;
  }
}

function isConflict(err: unknown): boolean {
  return hasStatusCode(err, 409);
}

function isNotFound(err: unknown): boolean {
  return hasStatusCode(err, 404);
}

function hasStatusCode(err: unknown, code: number): boolean {
  if (err && typeof err === "object") {
    const e = err as { statusCode?: number; response?: { statusCode?: number } };
    return e.statusCode === code || e.response?.statusCode === code;
  }
  return false;
}
