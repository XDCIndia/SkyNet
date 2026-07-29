#!/usr/bin/env bash
#
# refresh-fleet-agents.sh — refresh the SkyNet heartbeat agent on already-provisioned
# nodes, so telemetry added after they were onboarded starts flowing.
#
# WHY THIS EXISTS
#
# lib/onboarding.ts installs agents/skyone/agent.sh by curl-once, and remote
# auto-update was deliberately disabled as a remote-code-execution vector (#450).
# A provisioned node therefore never re-fetches its agent. Telemetry added later
# simply never arrives, and the dashboard cannot tell that apart from a healthy
# node reporting nothing.
#
# That is the single root cause behind three open issues:
#   #852  disk_percent populated in 0.262% of rows and frozen where present.
#         Verified by value shape: whole numbers (0, 55, 79, 80, 83, 84, 85) come
#         from agent.sh's `df -h`; one-decimal values (41.2, 63.8) come from the
#         Go agent's gopsutil. Two agent generations coexist in the fleet.
#   #837  peer_snapshots empty — the agent never sends peer detail.
#   #814  peer mesh has zero edges, downstream of #837.
#
# The dashboard-side write paths for all three are already merged and were proven
# working end to end against a throwaway database. Only the agents are stale.
#
# WHAT THIS DOES, AND DELIBERATELY DOES NOT DO
#
# It refreshes ONLY the agent script and restarts the service. It does NOT re-run
# `agent.sh --install`, because that rewrites /etc/xdc-node/skynet.conf — which
# carries NODE_NAME and the node's API configuration. Rewriting it risks changing
# a node's identity, so a node would stop matching its own row. Refreshing the
# script alone is the minimal change that fixes the telemetry gap.
#
# It is DRY-RUN BY DEFAULT. Nothing touches a node until you pass --apply.
#
# Usage:
#   ./scripts/refresh-fleet-agents.sh                 # dry run: list targets, change nothing
#   ./scripts/refresh-fleet-agents.sh --apply         # refresh every stale target
#   ./scripts/refresh-fleet-agents.sh --apply --host 1.2.3.4   # one node, to prove it works first
#   ./scripts/refresh-fleet-agents.sh --verify        # re-check telemetry after a refresh
#
# Environment:
#   SSH_USER   (default: root)
#   SSH_PORT   (default: 22)
#   SSH_KEY    (default: ~/.ssh/id_ed25519)
#   AGENT_URL  (default: the raw main URL used by lib/onboarding.ts)
#
# STRONGLY RECOMMENDED: run with --host against ONE node first, confirm with
# --verify that its disk_percent starts varying, and only then run the full pass.
# The fleet is 43 active nodes on 7 hosts, so a full pass is ~7 SSH operations —
# but one host carries 21 nodes, so a bad refresh there is not a small blast radius.

set -euo pipefail

SSH_USER="${SSH_USER:-root}"
SSH_PORT="${SSH_PORT:-22}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
AGENT_URL="${AGENT_URL:-https://raw.githubusercontent.com/XDCIndia/SkyNet/main/agents/skyone/agent.sh}"
AGENT_PATH="/usr/local/bin/skynet-agent.sh"
SERVICE="xdc-skynet-agent"

APPLY=0
VERIFY=0
ONE_HOST=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)  APPLY=1; shift ;;
    --verify) VERIFY=1; shift ;;
    --host)   ONE_HOST="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,50p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log()  { echo -e "${BLUE}[refresh]${NC} $*"; }
ok()   { echo -e "${GREEN}[OK]${NC}    $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC}  $*"; }
err()  { echo -e "${RED}[ERROR]${NC} $*" >&2; }

DASHBOARD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Read DATABASE_URL without exporting the whole env file into this shell.
db() {
  local url
  url="$(grep -m1 '^DATABASE_URL=' "${DASHBOARD_DIR}/.env" | cut -d= -f2-)"
  [[ -n "$url" ]] || { err "DATABASE_URL not found in ${DASHBOARD_DIR}/.env"; exit 1; }
  psql "$url" -tAc "$1"
}

# ---------------------------------------------------------------------------
# Which nodes need refreshing?
#
# A node is stale if it is actively reporting but has never sent a VARYING
# disk_percent. A frozen value (min = max) means an old agent captured it once;
# NULL means the agent predates disk collection entirely. Both need the refresh.
# ---------------------------------------------------------------------------
STALE_SQL="
SELECT n.node_ip
FROM skynet.nodes n
LEFT JOIN (
  SELECT node_id, COUNT(disk_percent) AS samples,
         MIN(disk_percent) AS mn, MAX(disk_percent) AS mx
  FROM skynet.node_metrics
  WHERE collected_at > NOW() - INTERVAL '6 hours'
  GROUP BY node_id
) m ON m.node_id = n.id
WHERE n.last_seen > NOW() - INTERVAL '10 minutes'
  AND n.node_ip IS NOT NULL
  AND (m.samples IS NULL OR m.samples = 0 OR m.mn = m.mx)
GROUP BY n.node_ip
ORDER BY n.node_ip;"
# NOTE: the per-node staleness test above (m.mn = m.mx) is evaluated BEFORE the
# collapse to distinct hosts, which is the correct order — a host is a refresh
# target if ANY node on it is stale. 43 active nodes sit on 7 hosts, so the pass
# is ~7 SSH operations, not 43.

if [[ "$VERIFY" == "1" ]]; then
  log "Telemetry check — is disk_percent varying yet?"
  db "
    -- Per-NODE, not per-host. 43 active nodes share only 7 distinct node_ip
    -- values (21/6/5/5/3/2/1), so grouping by IP conflates several nodes: a set
    -- of nodes each frozen at a DIFFERENT constant aggregates to min<>max and
    -- reads as VARYING when every one of them is actually stuck. Group by node.
    SELECT '  ' || COALESCE(n.node_ip,'(no ip)') || '  ' || LEFT(COALESCE(n.name,'?'), 28)
           || '  samples=' || COUNT(m.disk_percent)
           || CASE WHEN COUNT(m.disk_percent) = 0 THEN '   STILL SILENT'
                   WHEN MIN(m.disk_percent) = MAX(m.disk_percent) THEN '   STILL FROZEN at ' || MIN(m.disk_percent)
                   ELSE '   VARYING ' || MIN(m.disk_percent) || '-' || MAX(m.disk_percent) || ' (fixed)' END
    FROM skynet.nodes n
    JOIN skynet.node_metrics m ON m.node_id = n.id
      AND m.collected_at > NOW() - INTERVAL '1 hour'
    WHERE n.last_seen > NOW() - INTERVAL '10 minutes'
    GROUP BY n.id, n.node_ip, n.name
    ORDER BY 1;"

  echo
  log "A host is only fixed when EVERY node on it reports VARYING — one host runs 21 nodes."
  exit 0
fi

if [[ -n "$ONE_HOST" ]]; then
  TARGETS="$ONE_HOST"
  log "Single-host mode: ${ONE_HOST}"
else
  TARGETS="$(db "$STALE_SQL" | tr -d ' ' | grep -v '^$' || true)"
fi

COUNT="$(echo "$TARGETS" | grep -cv '^$' || true)"
if [[ "$COUNT" == "0" ]]; then
  ok "No stale nodes found — every active node is already reporting varying disk telemetry."
  exit 0
fi

log "${COUNT} node(s) reporting no or frozen disk telemetry:"
echo "$TARGETS" | sed 's/^/    /'

if [[ "$APPLY" != "1" ]]; then
  echo
  warn "DRY RUN — nothing was changed."
  warn "Refresh one node first:  $0 --apply --host <ip>"
  warn "Then verify:             $0 --verify"
  warn "Then the whole fleet:    $0 --apply"
  exit 0
fi

[[ -f "$SSH_KEY" ]] || { err "SSH key not found: ${SSH_KEY}"; exit 1; }

# The remote command. Refreshes the script and restarts the service; leaves
# /etc/xdc-node/skynet.conf untouched so node identity cannot change. Backs up
# the previous script so a bad agent build can be rolled back per node.
read -r -d '' REMOTE_CMD <<REMOTE || true
set -euo pipefail
if [ -f "${AGENT_PATH}" ]; then cp "${AGENT_PATH}" "${AGENT_PATH}.bak.\$(date +%s)"; fi
curl -fsSL "${AGENT_URL}" -o "${AGENT_PATH}.new"
# Refuse to install an empty or truncated download.
if [ ! -s "${AGENT_PATH}.new" ] || [ "\$(wc -c < "${AGENT_PATH}.new")" -lt 512 ]; then
  echo "downloaded agent looks truncated — aborting, existing agent left in place" >&2
  rm -f "${AGENT_PATH}.new"; exit 1
fi
chmod +x "${AGENT_PATH}.new"
mv "${AGENT_PATH}.new" "${AGENT_PATH}"
systemctl restart ${SERVICE} 2>/dev/null || systemctl start ${SERVICE} 2>/dev/null || true
systemctl is-active ${SERVICE} 2>/dev/null || echo "service not active — check 'systemctl status ${SERVICE}'"
REMOTE

FAILED=0
SUCCEEDED=0
while IFS= read -r host; do
  [[ -n "$host" ]] || continue
  log "Refreshing ${host} ..."
  if ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new \
         -i "$SSH_KEY" -p "$SSH_PORT" "${SSH_USER}@${host}" "bash -s" <<< "$REMOTE_CMD"; then
    ok "${host} refreshed"
    SUCCEEDED=$((SUCCEEDED + 1))
  else
    err "${host} FAILED — left on its previous agent (a .bak copy exists if the script was replaced)"
    FAILED=$((FAILED + 1))
  fi
done <<< "$TARGETS"

echo
ok "Refreshed ${SUCCEEDED} node(s); ${FAILED} failed."
log "Agents report every 30s. Wait a few minutes, then: $0 --verify"
log "Expect disk_percent to start VARYING. #852 closes when it does; #837/#814 need"
log "the peer-detail fields, which the same refreshed agent also sends."
[[ "$FAILED" == "0" ]] || exit 1
