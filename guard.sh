#!/usr/bin/env bash
#
# lib/guard.sh — PreToolUse hook. The deterministic security backstop.
#
# Claude Code runs this before a Bash/Write/Edit tool call, passing the tool input
# as JSON on stdin. Exit 2 BLOCKS the call (stderr is fed back to the model);
# exit 0 allows it. This veto does not depend on the model's judgment, so it holds
# even if a prompt is adversarial or the model misbehaves.
#
# It blocks a small, high-confidence set of irreversible / exfiltrating actions.
# Everything else is governed by the allow/deny rules in settings.local.json.

set -uo pipefail

raw="$(cat 2>/dev/null || true)"
# normalize: lowercase, collapse whitespace — robust to quoting/spacing tricks
norm="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | tr -s '[:space:]' ' ')"

block() { echo "guard.sh BLOCKED: $1" >&2; exit 2; }

# --- issues-only mode enforcement (deterministic; ignores what the prompt says) ---
# When ISSUES_ONLY=1, the ONLY repo mutation allowed is `gh issue` / `gh label`.
# Block PR creation, any push, and git write ops so no code change can slip through.
if [ "${ISSUES_ONLY:-0}" = "1" ]; then
  printf '%s' "$norm" | grep -Eq 'gh +pr +create'                 && block "ISSUES_ONLY mode: PR creation is disabled — raise a gh issue instead"
  printf '%s' "$norm" | grep -Eq 'git +push'                      && block "ISSUES_ONLY mode: pushes are disabled"
  printf '%s' "$norm" | grep -Eq 'git +(commit|merge|rebase|cherry-pick|branch +-|checkout +-b)' \
    && block "ISSUES_ONLY mode: git write ops are disabled — this mode only files issues"
fi

# --- pushes to the protected branch / force pushes -------------------------
if printf '%s' "$norm" | grep -Eq 'git +push'; then
  printf '%s' "$norm" | grep -Eq 'git +push.*(--force|-f |\+[a-z])' && block "force-push"
  printf '%s' "$norm" | grep -Eq 'git +push.*(origin +(main|master)|:(main|master)|head:(main|master))' \
    && block "push to protected branch (main/master) — stack PRs and let a human merge"
fi

# --- catastrophic deletes --------------------------------------------------
printf '%s' "$norm" | grep -Eq 'rm +(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r +-f|-f +-r)' \
  && printf '%s' "$norm" | grep -Eq 'rm +-[a-z]* +(/|~|\$home|\*|\.( |"|$))' \
  && block "rm -rf of a dangerous target (absolute path, ~, \$HOME, ., or *)"

# --- fork bomb -------------------------------------------------------------
printf '%s' "$raw" | grep -Eq ':\(\) *\{ *:\|: *& *\} *;:' && block "fork bomb"

# --- remote-code execution via pipe to shell -------------------------------
printf '%s' "$norm" | grep -Eq '(curl|wget|fetch)[^|]*\| *(sudo +)?(sh|bash|zsh|python|node)' \
  && block "piping a download straight into a shell/interpreter"

# --- disk / device clobber & perms -----------------------------------------
printf '%s' "$norm" | grep -Eq 'dd +.*of=/dev/'              && block "dd to a device node"
printf '%s' "$norm" | grep -Eq 'chmod +-r? *777 +(/|~|\.)'   && block "world-writable chmod on /, ~, or ."
printf '%s' "$norm" | grep -Eq 'mkfs(\.| )'                  && block "filesystem format"

# --- writes/reads to sensitive paths (Write|Edit and any tool) -------------
fp="$(printf '%s' "$raw" | jq -r '.tool_input.file_path // .tool_input.path // empty' 2>/dev/null || true)"
target="$(printf '%s\n%s' "$norm" "$(printf '%s' "$fp" | tr '[:upper:]' '[:lower:]')")"
printf '%s' "$target" | grep -Eq '(^|[/" =])(/etc/|/usr/|/bin/|/boot/|/sys/|/proc/)' \
  && block "touching a system path (/etc, /usr, /bin, /boot, /sys, /proc)"
printf '%s' "$target" | grep -Eq '\.ssh/|\.aws/credentials|id_rsa|id_ed25519|\.pem( |$)|\.kube/config' \
  && block "touching credential/key material"
printf '%s' "$target" | grep -Eq '(^|/)\.git/(config|hooks)/' \
  && block "writing into .git internals"

exit 0
