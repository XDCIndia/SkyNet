#!/usr/bin/env bash
# install-hooks.sh — copies project git hooks into .git/hooks/
#
# Run once after cloning:
#   bash dashboard/scripts/install-hooks.sh
#
# Hooks installed:
#   pre-push (advisory schema-drift warning)
#
# All hooks are advisory by default (exit 0 even on failure) — CI is the
# authoritative enforcement point. See each hook script for details.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "${SCRIPT_DIR}" rev-parse --show-toplevel)"
HOOKS_DIR="${REPO_ROOT}/.git/hooks"

if [ ! -d "${HOOKS_DIR}" ]; then
  echo "ERROR: .git/hooks directory not found at ${HOOKS_DIR}"
  exit 1
fi

install_hook() {
  local src="${SCRIPT_DIR}/$1"
  local dst="${HOOKS_DIR}/$2"

  if [ ! -f "${src}" ]; then
    echo "WARNING: hook source not found: ${src}"
    return
  fi

  cp "${src}" "${dst}"
  chmod +x "${dst}"
  echo "Installed: ${dst}"
}

install_hook "pre-push.hook" "pre-push"

echo ""
echo "Git hooks installed. To skip a hook on a specific operation use --no-verify."
echo "Example: git push --no-verify"
