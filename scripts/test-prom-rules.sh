#!/usr/bin/env bash
# Validate monitoring/rules with promtool (#1145).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../monitoring/rules"
if ! command -v promtool >/dev/null 2>&1; then
  echo "promtool not found. Install Prometheus (https://prometheus.io/download/) and re-run." >&2
  exit 127
fi
promtool check rules skynet.rules.yml
promtool test rules skynet.rules.test.yml
