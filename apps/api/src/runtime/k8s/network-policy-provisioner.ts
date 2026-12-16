import type * as k8s from "@kubernetes/client-node";

const POLICY_NAME = "wv-default-deny";

export interface NetworkPolicyConfig {
  ingressControllerNamespace: string;
  apiNamespace: string;
  previewPorts: number[];
}

export async function ensureNetworkPolicy(
  netApi: k8s.NetworkingV1Api,
  ns: string,
  config: NetworkPolicyConfig,
): Promise<void> {
  const body: k8s.V1NetworkPolicy = {
    metadata: { name: POLICY_NAME, namespace: ns },
    spec: {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          _from: [{ podSelector: {} }],
        },
        {
          _from: [
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name":
                    config.ingressControllerNamespace,
                },
              },
            },
          ],
          ports: config.previewPorts.map((port) => ({
            port,
            protocol: "TCP" as const,
          })),
        },
      ],
      egress: [
        // Intra-namespace
        { to: [{ podSelector: {} }] },
        // DNS
        {
          to: [
            {
              namespaceSelector: {
                matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
              },
            },
          ],
          ports: [
            { port: 53, protocol: "UDP" as const },
            { port: 53, protocol: "TCP" as const },
          ],
        },
        // WithVibe API
        {
          to: [
            {
              namespaceSelector: {
                matchLabels: {
                  "kubernetes.io/metadata.name": config.apiNamespace,
                },
              },
            },
          ],
          ports: [{ port: 4000, protocol: "TCP" as const }],
        },
        // External HTTPS (GitHub, ECR, Anthropic/Bedrock)
        {
          to: [
            {
              ipBlock: {
                cidr: "0.0.0.0/0",
                except: [
                  "10.0.0.0/8",
                  "172.16.0.0/12",
                  "192.168.0.0/16",
                  "169.254.169.254/32",
                ],
              },
            },
          ],
          ports: [{ port: 443, protocol: "TCP" as const }],
        },
        // External HTTP (package registries)
        {
          to: [
            {
              ipBlock: {
                cidr: "0.0.0.0/0",
                except: [
                  "10.0.0.0/8",
                  "172.16.0.0/12",
                  "192.168.0.0/16",
                  "169.254.169.254/32",
                ],
              },
            },
          ],
          ports: [{ port: 80, protocol: "TCP" as const }],
        },
        // RDS (optional, only if configured)
        {
          to: [
            {
              ipBlock: {
                cidr: "0.0.0.0/0",
                except: ["169.254.169.254/32"],
              },
            },
          ],
          ports: [{ port: 5432, protocol: "TCP" as const }],
        },
      ],
    },
  };
  try {
    await netApi.createNamespacedNetworkPolicy({ namespace: ns, body });
  } catch (err: unknown) {
    if (isConflict(err)) {
      await netApi.patchNamespacedNetworkPolicy({
        name: POLICY_NAME,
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
