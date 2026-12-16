import type * as k8s from "@kubernetes/client-node";

const SA_NAME = "wv-runner";
const ROLE_NAME = "wv-runner-role";
const BINDING_NAME = "wv-runner-binding";

export async function ensureRbac(
  coreApi: k8s.CoreV1Api,
  rbacApi: k8s.RbacAuthorizationV1Api,
  ns: string,
  irsaRoleArn?: string,
): Promise<void> {
  await ensureServiceAccount(coreApi, ns, irsaRoleArn);
  await ensureRole(rbacApi, ns);
  await ensureRoleBinding(rbacApi, ns);
}

async function ensureServiceAccount(
  coreApi: k8s.CoreV1Api,
  ns: string,
  irsaRoleArn?: string,
): Promise<void> {
  const annotations: Record<string, string> = {};
  if (irsaRoleArn) {
    annotations["eks.amazonaws.com/role-arn"] = irsaRoleArn;
  }
  const body: k8s.V1ServiceAccount = {
    metadata: { name: SA_NAME, namespace: ns, annotations },
  };
  try {
    await coreApi.createNamespacedServiceAccount({ namespace: ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await coreApi.patchNamespacedServiceAccount({
        name: SA_NAME,
        namespace: ns,
        body,

      });
    } else {
      throw err;
    }
  }
}

async function ensureRole(
  rbacApi: k8s.RbacAuthorizationV1Api,
  ns: string,
): Promise<void> {
  const body: k8s.V1Role = {
    metadata: { name: ROLE_NAME, namespace: ns },
    rules: [
      {
        apiGroups: [""],
        resources: ["pods", "pods/log", "services", "configmaps", "secrets", "persistentvolumeclaims"],
        verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
      },
      {
        apiGroups: ["apps"],
        resources: ["deployments", "statefulsets"],
        verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
      },
      {
        apiGroups: ["networking.k8s.io"],
        resources: ["ingresses"],
        verbs: ["get", "list", "watch", "create", "update", "patch", "delete"],
      },
    ],
  };
  try {
    await rbacApi.createNamespacedRole({ namespace: ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await rbacApi.patchNamespacedRole({
        name: ROLE_NAME,
        namespace: ns,
        body,

      });
    } else {
      throw err;
    }
  }
}

async function ensureRoleBinding(
  rbacApi: k8s.RbacAuthorizationV1Api,
  ns: string,
): Promise<void> {
  const body: k8s.V1RoleBinding = {
    metadata: { name: BINDING_NAME, namespace: ns },
    roleRef: {
      apiGroup: "rbac.authorization.k8s.io",
      kind: "Role",
      name: ROLE_NAME,
    },
    subjects: [{ kind: "ServiceAccount", name: SA_NAME, namespace: ns }],
  };
  try {
    await rbacApi.createNamespacedRoleBinding({ namespace: ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await rbacApi.patchNamespacedRoleBinding({
        name: BINDING_NAME,
        namespace: ns,
        body,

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
