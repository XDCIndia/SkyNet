#!/usr/bin/env bash
# install-hooks.sh — copies project git hooks into .git/hooks/
#
# Run once after cloning:
#   bash dashboard/scripts/install-hooks.sh
#
# Hooks installed:
#   pre-push   (advisory schema-drift warning)
#   pre-commit (BLOCKING migration-id gate, #885 — only runs when the commit
#               touches dashboard/migrations/)
#
# Most hooks here are advisory by default (exit 0 even on failure) — CI is
# the authoritative enforcement point. pre-commit is the one exception: it
# blocks on a colliding/missing/loose migration id, since that bug class has
# caused three production incidents (#778, #774, #228). See each hook script
# for details.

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
install_hook "pre-commit.hook" "pre-commit"

echo ""
echo "Git hooks installed. To skip a hook on a specific operation use --no-verify."
echo "Example: git push --no-verify"
