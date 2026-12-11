#!/usr/bin/env bash
# smoke-test.sh — Verify the withvibe-poc deployment is healthy.
#
# Usage: ./smoke-test.sh [namespace]
set -euo pipefail

NS="${1:-withvibe-demo}"
DEPLOY="withvibe-poc"
SVC="withvibe-poc"
TIMEOUT="${TIMEOUT:-300s}"

echo "=== withvibe-poc Smoke Test ==="
echo "Namespace: $NS"
echo ""

# 1. Wait for rollout
echo "--- Waiting for deployment rollout (timeout: $TIMEOUT) ---"
kubectl rollout status deployment/$DEPLOY -n "$NS" --timeout="$TIMEOUT"

# 2. Check pod status
echo ""
echo "--- Pod status ---"
kubectl get pods -n "$NS" -l app.kubernetes.io/name=withvibe-poc -o wide

# 3. Check all containers are ready
echo ""
echo "--- Container readiness ---"
POD=$(kubectl get pod -n "$NS" -l app.kubernetes.io/name=withvibe-poc -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [[ -z "$POD" ]]; then
  echo "ERROR: No pod found!"
  exit 1
fi

READY=$(kubectl get pod "$POD" -n "$NS" -o jsonpath='{.status.containerStatuses[*].ready}')
echo "  Pod: $POD"
echo "  Container ready states: $READY"

if echo "$READY" | grep -q "false"; then
  echo ""
  echo "WARN: Not all containers are ready. Checking logs..."
  for c in dind postgres api web; do
    echo ""
    echo "--- Last 20 lines from $c ---"
    kubectl logs "$POD" -n "$NS" -c "$c" --tail=20 2>/dev/null || echo "  (container $c not found or not started)"
  done
  exit 1
fi

# 4. Port-forward and curl health endpoints
echo ""
echo "--- Starting port-forward for health checks ---"
kubectl port-forward -n "$NS" "svc/$SVC" 3000:3000 4000:4000 &
PF_PID=$!
sleep 3

echo ""
echo "--- Checking web (port 3000) ---"
HTTP_WEB=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/ 2>/dev/null || echo "000")
echo "  HTTP status: $HTTP_WEB"

echo ""
echo "--- Checking api (port 4000) ---"
HTTP_API=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4000/api/health 2>/dev/null || echo "000")
echo "  HTTP status: $HTTP_API"

kill $PF_PID 2>/dev/null || true
wait $PF_PID 2>/dev/null || true

echo ""
if [[ "$HTTP_WEB" =~ ^(200|302|304)$ ]] && [[ "$HTTP_API" =~ ^(200|302|304)$ ]]; then
  echo "=== SMOKE TEST PASSED ==="
else
  echo "=== SMOKE TEST FAILED ==="
  echo "  web=$HTTP_WEB  api=$HTTP_API"
  echo "  Check pod logs: kubectl logs $POD -n $NS -c api --tail=50"
  exit 1
fi
