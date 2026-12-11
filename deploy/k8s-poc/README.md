# withvibe K8s POC — Single-Pod Sidecar Deployment

A Kubernetes deployment package that runs the full withvibe stack (web, api, postgres, Docker-in-Docker) in a **single Pod** with shared `localhost` networking. Works identically on **Minikube** and **AWS EKS**.

## Architecture

```
┌─────────────────────── Pod: withvibe-poc ────────────────────────┐
│                                                                  │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌────────────────┐   │
│  │   web    │  │   api    │  │ postgres │  │  dind (Docker  │   │
│  │ (Next.js)│  │ (NestJS) │  │ 17-alpine│  │  in Docker)    │   │
│  │  :3000   │  │  :4000   │  │  :5432   │  │  :2375         │   │
│  └──────────┘  └──────────┘  └──────────┘  └────────────────┘   │
│       ▲              ▲              ▲              ▲              │
│       └──────────────┴──────────────┴──────────────┘              │
│                    localhost (shared network namespace)            │
│                                                                  │
│  Volumes:                                                        │
│    - PVC (shared-data): pgdata, code-tunnel, claude-home         │
│    - emptyDir (dind-storage): Docker overlay layers              │
│    - emptyDir (repos): shared repo clone directory               │
└──────────────────────────────────────────────────────────────────┘
```

### Docker Socket Workaround

The withvibe `api` normally mounts the host's `/var/run/docker.sock` (DooD) to spawn per-environment compose stacks. In K8s, mounting the node's Docker socket is a security anti-pattern and doesn't work on containerd-only nodes (EKS, GKE).

This POC uses a **Docker-in-Docker (DinD) sidecar** running inside the same Pod:
- The `dind` container runs a full Docker daemon on `tcp://localhost:2375`
- The `api` container is configured with `DOCKER_HOST=tcp://localhost:2375`
- No host socket mount needed — works on any K8s node runtime

> **Note:** The DinD container runs as `privileged: true`. For production, consider rootless DinD or Sysbox.

## Prerequisites

### All platforms

- **Docker** (for building images)
- **kubectl** (v1.28+)
- **Helm** (v3+)
- **Minikube** (for local testing) or an EKS cluster

### Windows (WSL2 required)

Minikube on Windows needs WSL2 and Docker Desktop. Run everything from a WSL2
terminal (Ubuntu recommended), not from PowerShell or Git Bash.

```bash
# 1. Install WSL2 (if not already — run from PowerShell as Admin, then reboot)
#    wsl --install -d Ubuntu

# 2. Inside WSL2, install the tools:
# Docker — install Docker Desktop for Windows, enable "Use WSL 2 based engine"
#   and enable the Ubuntu distro under Settings → Resources → WSL Integration.
#   Verify: docker info

# kubectl
curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
sudo install -o root -g root -m 0755 kubectl /usr/local/bin/kubectl

# Helm
curl https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash

# Minikube
curl -LO https://storage.googleapis.com/minikube/releases/latest/minikube-linux-amd64
sudo install minikube-linux-amd64 /usr/local/bin/minikube
```

### macOS / Linux

```bash
# Docker: install from https://docs.docker.com/get-docker/
# kubectl: https://kubernetes.io/docs/tasks/tools/
# Helm:
curl https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
# Minikube:
curl -LO https://storage.googleapis.com/minikube/releases/latest/minikube-linux-amd64
sudo install minikube-linux-amd64 /usr/local/bin/minikube
# (macOS: brew install minikube)
```

## Quick Start — Minikube

> **Windows users:** run all commands below inside WSL2 (Ubuntu terminal), not
> PowerShell. Ensure Docker Desktop's WSL integration is enabled.

```bash
# 1. Start Minikube (if not running)
#    --driver=docker works on WSL2, macOS, and Linux
minikube start --cpus=2 --memory=4096 --driver=docker

# 2. Clone the repo (if you haven't) and cd in
cd withvibe/deploy/k8s-poc
chmod +x build-images.sh smoke-test.sh

# 3. Build images and load into Minikube
./build-images.sh --load-minikube

# 4. Generate secrets
export PG_PASS=$(openssl rand -hex 24)
export JWT_SECRET=$(openssl rand -hex 32)

# 5. Deploy with Helm
helm install withvibe-poc ./chart \
  --namespace withvibe-demo \
  --create-namespace \
  --set secrets.postgresPassword="$PG_PASS" \
  --set secrets.internalJwtSecret="$JWT_SECRET" \
  --set secrets.anthropicApiKey="sk-ant-YOURKEY"

# 6. Wait for rollout (may take 2-5 min on first deploy)
kubectl rollout status deployment/withvibe-poc -n withvibe-demo --timeout=300s

# 7. Check all containers are running
kubectl get pods -n withvibe-demo

# 8. Port-forward and access
kubectl port-forward -n withvibe-demo svc/withvibe-poc 3000:3000 4000:4000

# Open http://localhost:3000 in your browser
# (on WSL2, localhost is shared with the Windows host — works in Windows browser)

# 9. Run smoke test (optional)
./smoke-test.sh
```

### Troubleshooting Minikube

| Problem | Fix |
|---|---|
| `minikube start` fails on WSL2 | Ensure Docker Desktop WSL integration is on; run `docker info` first |
| Images not found after `helm install` | Re-run `./build-images.sh --load-minikube`; check `minikube image ls` |
| Pod stuck in `ContainerCreating` | Check events: `kubectl describe pod -n withvibe-demo` |
| DinD container `CrashLoopBackOff` | Minikube needs `--driver=docker`; `--driver=none` blocks privileged |
| Port-forward not reachable | On WSL2, use `localhost` in your Windows browser (port forwarding is shared) |
| Stale certs on `minikube start` | Run `minikube delete` then `minikube start` again |
| Memory error on start | Use `--memory=3072` or raise WSL2 limit in `C:\Users\<you>\.wslconfig` |

## Quick Start — AWS EKS

```bash
# 1. Build and push images to ECR
export ECR_REGISTRY=123456789.dkr.ecr.us-east-1.amazonaws.com
export AWS_REGION=us-east-1

# Create ECR repos (one-time)
aws ecr create-repository --repository-name withvibe/api --region $AWS_REGION
aws ecr create-repository --repository-name withvibe/web --region $AWS_REGION

# Build and push
./build-images.sh --push-ecr

# 2. Generate secrets
export PG_PASS=$(openssl rand -hex 24)
export JWT_SECRET=$(openssl rand -hex 32)

# 3. Deploy with EKS overrides
helm install withvibe-poc ./chart \
  --namespace withvibe-demo \
  --create-namespace \
  -f ./chart/values-eks.yaml \
  --set image.registry="$ECR_REGISTRY" \
  --set secrets.postgresPassword="$PG_PASS" \
  --set secrets.internalJwtSecret="$JWT_SECRET" \
  --set secrets.anthropicApiKey="sk-ant-YOURKEY"

# 4. Port-forward (or enable ingress in values-eks.yaml)
kubectl port-forward -n withvibe-demo svc/withvibe-poc 3000:3000 4000:4000
```

## Using an External Database

To skip the in-pod postgres and use an external DB (e.g., RDS):

```bash
helm install withvibe-poc ./chart \
  --set externalDatabaseUrl="postgresql://user:pass@your-rds.cluster.amazonaws.com:5432/withvibe" \
  --set secrets.internalJwtSecret="$JWT_SECRET" \
  ...
```

The postgres container will not be created.

## Database Migration

The `api` container's entrypoint runs `prisma db push` on startup, which:
- Creates all tables on a fresh database
- Is idempotent on an already-synced database
- Retries transient connection errors (postgres still booting)

No separate init container or Job is needed.

## Configuration Reference

| Value | Description | Default |
|---|---|---|
| `image.registry` | Container registry prefix | `""` (Docker Hub) |
| `image.pullPolicy` | Image pull policy | `Always` |
| `storage.storageClassName` | PVC storage class | `standard` |
| `storage.size` | PVC size | `20Gi` |
| `externalDatabaseUrl` | External DB URL (skips postgres container) | `""` |
| `secrets.postgresPassword` | Postgres password | MUST CHANGE |
| `secrets.internalJwtSecret` | JWT signing secret (32+ hex chars) | MUST CHANGE |
| `secrets.anthropicApiKey` | Anthropic API key | `""` |
| `config.repoBaseDir` | Repo clone mount path | `/data/repos` |
| `config.demoMode` | Enable demo mode | `""` |
| `ingress.enabled` | Create Ingress resource | `false` |

## Security

- **NetworkPolicy** restricts ingress to ports 3000/4000 and egress to DNS, HTTP, and HTTPS only
- **imagePullPolicy: Always** ensures fresh images on every deploy
- **Secrets** are stored in a K8s Secret resource; for production use `values-secret.yaml` (gitignored) instead of `--set` on the CLI to avoid shell history exposure
- **DinD runs privileged** — required for nested Docker; use Sysbox or rootless DinD for hardened setups

## Known Limitations (POC)

1. **Single replica only** — the RWO PVC and in-pod postgres prevent horizontal scaling
2. **DinD runs privileged** — required for nested Docker; use Sysbox or rootless DinD for hardened setups
3. **No persistent DinD layers** — env container images are re-pulled after pod restart (emptyDir)
4. **Path parity** — `REPO_BASE_DIR` must match between api and dind; handled via shared `repos` emptyDir volume
5. **No Traefik** — subdomain routing for per-env services is not wired; envs use port-mode only

## Upgrading

```bash
# Rebuild images, re-load/push, then:
helm upgrade withvibe-poc ./chart \
  --namespace withvibe-demo \
  --reuse-values \
  --set api.tag=v1.2.3 \
  --set web.tag=v1.2.3
```

## Teardown

```bash
helm uninstall withvibe-poc -n withvibe-demo
kubectl delete pvc withvibe-poc-data -n withvibe-demo  # optional: removes data
kubectl delete namespace withvibe-demo
```
