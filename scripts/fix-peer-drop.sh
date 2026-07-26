#!/bin/bash
# Fix for Issue #699: Peer count dropped to 0
# Node: xdc04-apo-nm, IP: 194.163.156.211
#
# Modifies host firewall rules and restarts the node. Requires typed
# confirmation; set FORCE=1 to skip the prompt.

set -euo pipefail

echo "=== Peer Drop Fix for xdc04-apo-nm ==="
echo "This will open ports 30303/tcp+udp in ufw and restart the xdc node."

if [ "${FORCE:-0}" != "1" ]; then
    read -r -p "Type 'yes' to continue: " answer
    if [ "${answer}" != "yes" ]; then
        echo "Aborted — no changes made."
        exit 1
    fi
fi

# Check and fix firewall
if command -v ufw >/dev/null 2>&1; then
    sudo ufw allow 30303/tcp
    sudo ufw allow 30303/udp
else
    echo "WARNING: ufw not found — skipping firewall rules" >&2
fi

# Restart node to reconnect to peers
if ! docker-compose restart xdc && ! docker restart xdc-node; then
    echo "ERROR: could not restart node — manual restart required" >&2
    exit 1
fi

echo "Fix applied. Monitor peer count over next 5 minutes."
