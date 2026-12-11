#!/usr/bin/env bash
# build-images.sh — Build all withvibe images for the K8s POC.
#
# Usage:
#   ./build-images.sh                  # build only
#   ./build-images.sh --load-minikube  # build + minikube image load
#   ./build-images.sh --push-ecr       # build + push to ECR
#
# Prerequisites:
#   - Docker (or Podman w/ docker compat)
#   - For --load-minikube: `minikube` on PATH
#   - For --push-ecr: `aws` CLI configured + ECR_REGISTRY env var
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

TAG="${WITHVIBE_VERSION:-latest}"
ECR_REGISTRY="${ECR_REGISTRY:-}"

IMAGES=(
  "withvibe/api:$TAG:apps/api/Dockerfile"
  "withvibe/web:$TAG:apps/web/Dockerfile"
)

echo "=== Building withvibe images (tag: $TAG) ==="

for entry in "${IMAGES[@]}"; do
  IFS=':' read -r name tag dockerfile <<< "$entry"
  full_tag="${name}:${tag}"
  echo ""
  echo "--- Building $full_tag from $dockerfile ---"
  docker build \
    -t "$full_tag" \
    -f "$REPO_ROOT/$dockerfile" \
    "$REPO_ROOT"
done

# --- Minikube load --------------------------------------------------------
if [[ "${1:-}" == "--load-minikube" ]]; then
  echo ""
  echo "=== Loading images into Minikube ==="
  for entry in "${IMAGES[@]}"; do
    IFS=':' read -r name tag _ <<< "$entry"
    full_tag="${name}:${tag}"
    echo "  minikube image load $full_tag"
    minikube image load "$full_tag"
  done
  echo "Done. Images available inside Minikube."
fi

# --- ECR push -------------------------------------------------------------
if [[ "${1:-}" == "--push-ecr" ]]; then
  if [[ -z "$ECR_REGISTRY" ]]; then
    echo "ERROR: ECR_REGISTRY not set. Export it first:" >&2
    echo "  export ECR_REGISTRY=123456789.dkr.ecr.us-east-1.amazonaws.com" >&2
    exit 1
  fi
  echo ""
  echo "=== Pushing images to ECR ($ECR_REGISTRY) ==="
  aws ecr get-login-password --region "${AWS_REGION:-us-east-1}" \
    | docker login --username AWS --password-stdin "$ECR_REGISTRY"

  for entry in "${IMAGES[@]}"; do
    IFS=':' read -r name tag _ <<< "$entry"
    local_tag="${name}:${tag}"
    ecr_tag="${ECR_REGISTRY}/${name}:${tag}"
    echo "  tagging $local_tag -> $ecr_tag"
    docker tag "$local_tag" "$ecr_tag"
    docker push "$ecr_tag"
  done
  echo "Done. Set image.registry in values.yaml to: $ECR_REGISTRY"
fi

echo ""
echo "=== Build complete ==="
