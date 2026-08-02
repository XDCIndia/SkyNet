#!/usr/bin/env bash
# Regression test for #987 (Postgres/Redis run as root; secret.yaml plaintext
# secrets) and #978 (agent xdc-node exposes admin/debug RPC + secret in CLI
# args), scoped to deploy/helm/skynet.
#
# Not packaged with the chart (.helmignore excludes tests/). Run directly:
#   deploy/helm/skynet/tests/security-regression.test.sh
#
# Requires `helm` on PATH, or HELM=/path/to/helm in the environment.
set -euo pipefail

HELM="${HELM:-helm}"
CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SECRET_VALUE="regression-test-ethstats-secret-should-never-be-literal"

fail() { echo "FAIL: $1" >&2; exit 1; }

render() {
  # Sets both the pre-fix value path (agent.xdcNode.ethstatsSecret) and the
  # post-fix one (secrets.agentEthstatsSecret) so this script renders
  # successfully against either revision of the chart; unknown --set keys
  # are harmless no-ops against whichever revision doesn't declare them.
  "$HELM" template skynet "$CHART_DIR" \
    --set secrets.dbPassword=x \
    --set secrets.redisPassword=y \
    --set secrets.apiKeys=z \
    --set agent.enabled=true \
    --set agent.xdcNode.enabled=true \
    --set agent.xdcNode.ethstatsNodeName=node1 \
    --set agent.xdcNode.ethstatsSecret="$SECRET_VALUE" \
    --set secrets.agentEthstatsSecret="$SECRET_VALUE"
}

OUT="$(render)" || fail "helm template failed to render (issue: chart must render cleanly)"

extract_source() {
  # Prints the manifest block for a given "# Source: ..." template path.
  awk -v src="# Source: skynet/templates/$1" '
    $0 == src { show=1 }
    show && /^---/ && $0 != src { show=0 }
    show { print }
  ' <<<"$OUT"
}

echo "1/4 postgres-statefulset.yaml must set runAsNonRoot: true"
PG_BLOCK="$(extract_source postgres-statefulset.yaml)"
grep -q "runAsNonRoot: true" <<<"$PG_BLOCK" || fail "postgres StatefulSet has no runAsNonRoot: true — Postgres runs as root (#987)"

echo "2/4 redis-statefulset.yaml must set runAsNonRoot: true"
REDIS_BLOCK="$(extract_source redis-statefulset.yaml)"
grep -q "runAsNonRoot: true" <<<"$REDIS_BLOCK" || fail "redis StatefulSet has no runAsNonRoot: true — Redis runs as root (#987)"

echo "3/4 agent-statefulset.yaml xdc-node must not enable admin/debug RPC by default"
AGENT_BLOCK="$(extract_source agent-statefulset.yaml)"
grep -q -- "--rpcapi=.*admin" <<<"$AGENT_BLOCK" && fail "xdc-node --rpcapi exposes admin/debug by default (#978)"
grep -q -- "--rpcapi=.*debug" <<<"$AGENT_BLOCK" && fail "xdc-node --rpcapi exposes admin/debug by default (#978)"

echo "4/4 agent-statefulset.yaml must not embed the ethstats secret literally in args"
grep -q -- "--ethstats=.*${SECRET_VALUE}" <<<"$AGENT_BLOCK" && fail "ethstats secret appears literally in xdc-node args (#978 — visible via kubectl describe pod/ps)"
grep -q "${SECRET_VALUE}" <<<"$AGENT_BLOCK" && fail "ethstats secret literal found somewhere in the agent StatefulSet manifest (#978)"

echo "ALL PASS"
