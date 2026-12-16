import type * as k8s from "@kubernetes/client-node";

export interface IngressConfig {
  ns: string;
  envSlug: string;
  previewDomain: string;
  ingressClassName: string;
  tlsSecretName?: string;
}

export async function ensureIngress(
  netApi: k8s.NetworkingV1Api,
  config: IngressConfig,
): Promise<void> {
  const host = `${config.envSlug}.${config.previewDomain}`;
  const name = "wv-preview";

  const tls: k8s.V1IngressTLS[] | undefined = config.tlsSecretName
    ? [{ hosts: [host], secretName: config.tlsSecretName }]
    : undefined;

  const body: k8s.V1Ingress = {
    metadata: {
      name,
      namespace: config.ns,
      annotations: {
        "nginx.ingress.kubernetes.io/proxy-body-size": "50m",
      },
    },
    spec: {
      ingressClassName: config.ingressClassName,
      tls,
      rules: [
        {
          host,
          http: {
            paths: [
              {
                path: "/",
                pathType: "Prefix",
                backend: {
                  service: {
                    name: "wv-preview",
                    port: { number: 3000 },
                  },
                },
              },
              {
                path: "/code",
                pathType: "Prefix",
                backend: {
                  service: {
                    name: "wv-preview",
                    port: { number: 8080 },
                  },
                },
              },
            ],
          },
        },
      ],
    },
  };
  try {
    await netApi.createNamespacedIngress({ namespace: config.ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await netApi.patchNamespacedIngress({
        name,
        namespace: config.ns,
        body,

      });
    } else {
      throw err;
    }
  }
}

export async function deleteIngress(
  netApi: k8s.NetworkingV1Api,
  ns: string,
): Promise<void> {
  try {
    await netApi.deleteNamespacedIngress({ name: "wv-preview", namespace: ns });
  } catch (err: unknown) {
    if (!isNotFound(err)) throw err;
  }
}

function isConflict(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { statusCode?: number; response?: { statusCode?: number } };
    return e.statusCode === 409 || e.response?.statusCode === 409;
  }
  return false;
}

function isNotFound(err: unknown): boolean {
  if (err && typeof err === "object") {
    const e = err as { statusCode?: number; response?: { statusCode?: number } };
    return e.statusCode === 404 || e.response?.statusCode === 404;
  }
  return false;
}
