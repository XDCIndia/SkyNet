#!/bin/bash
# Fix for Issues #697, #698: Sync stalled
# Nodes: xdc04-apo-nm, xdc04-apo-erigon
#
# DESTRUCTIVE: can delete chain data (nethermind bad-blocks) or bounce the
# node stack. Requires typed confirmation; set FORCE=1 to skip the prompt.

set -euo pipefail

NODE_NAME="${NODE_NAME:-unknown}"
CLIENT_TYPE="${CLIENT_TYPE:-unknown}"

confirm() {
    if [ "${FORCE:-0}" = "1" ]; then
        return 0
    fi
    local answer
    read -r -p "Type 'yes' to continue: " answer
    [ "${answer}" = "yes" ]
}

echo "=== Sync Stall Fix ==="
echo "Node: ${NODE_NAME}"
echo "Client: ${CLIENT_TYPE}"

# Client-specific fixes
case "${CLIENT_TYPE}" in
    "nethermind")
        echo "About to DELETE /xdcdata/xdc/chaindata/bad-blocks on ${NODE_NAME}."
        if ! confirm; then
            echo "Aborted — no changes made."
            exit 1
        fi
        rm -rf /xdcdata/xdc/chaindata/bad-blocks
        ;;
    "erigon")
        echo "About to run 'docker-compose down && up -d' on ${NODE_NAME} (node downtime)."
        if ! confirm; then
            echo "Aborted — no changes made."
            exit 1
        fi
        docker-compose down
        sleep 10
        docker-compose up -d
        ;;
    *)
        echo "About to restart the xdc service on ${NODE_NAME}."
        if ! confirm; then
            echo "Aborted — no changes made."
            exit 1
        fi
        docker-compose restart xdc
        ;;
esac

echo "Fix applied. Check sync status in 5 minutes."
