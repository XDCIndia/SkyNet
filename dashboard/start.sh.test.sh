#!/usr/bin/env bash
# Regression tests for start.sh (#980): unsafe env sourcing, swallowed build
# errors, invalid DB default.
#
# These tests extract the relevant logic straight out of a given start.sh
# (via marker-bounded `awk` slices — see extract()) into isolated temp
# directories, with a stubbed `npm` on PATH, and exercise it there. They
# NEVER execute start.sh itself and NEVER invoke the real npm/Next.js/tsx —
# doing so would start ws-server.ts, ethstats-server.ts, geo-enrich-worker.ts
# and a real Next.js process, which boot the background job schedulers
# against the live database (forbidden — see AGENTS.md / issue #980 brief).
#
# Each test runs twice: once against the version of start.sh at origin/main
# (pre-fix, fetched via `git show`) and once against the working tree's
# start.sh (post-fix). This proves the defect is real (pre-fix fails) and
# that the fix closes it (post-fix passes), using the actual file content
# both times rather than a reimplementation.
#
# Usage: bash dashboard/start.sh.test.sh

set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${DIR}/.." && pwd)"

NEW_START_SH="${DIR}/start.sh"
OLD_START_SH="$(mktemp)"
git -C "${REPO_ROOT}" show origin/main:dashboard/start.sh > "${OLD_START_SH}" 2>/dev/null \
  || { echo "Could not read origin/main:dashboard/start.sh via git show" >&2; exit 2; }

TOTAL_FAIL=0

# extract FILE START_NEEDLE END_NEEDLE
# Prints the lines strictly between (not including) the first line
# containing START_NEEDLE and the next line containing END_NEEDLE, using
# plain substring matching (not regex) so lines with $, ", etc. are safe.
extract() {
  local file="$1" start="$2" end="$3"
  awk -v s="$start" -v e="$end" '
    index($0, s) { f=1; next }
    index($0, e) { f=0 }
    f { print }
  ' "$file"
}

# ---------------------------------------------------------------------------
# Section A: env-loading fragment (from just after `cd "$SCRIPT_DIR"` to just
# before the `echo "=== ` banner) — identical anchor lines in both the old
# and new file, so this bounds "load env + apply/validate DB config" in
# either version without needing version-specific markers.
# ---------------------------------------------------------------------------
env_fragment() {
  extract "$1" 'cd "$SCRIPT_DIR"' 'echo "==='
}

# ---------------------------------------------------------------------------
# Section B: build-gate fragment (the MODE dev/prod branch that builds and
# starts Next.js) — bounded by the `# Start Next.js` / `# Cleanup on exit`
# comments present in both versions.
# ---------------------------------------------------------------------------
build_fragment() {
  extract "$1" '# Start Next.js' '# Cleanup on exit'
}

run_case() {
  # run_case NAME TEST_FN — runs TEST_FN once against the pre-fix
  # (origin/main) start.sh and once against the post-fix (working tree) one.
  local name="$1"; local fn="$2"
  echo ""
  echo "== $name =="
  local old_dir new_dir
  old_dir="$(mktemp -d)"; new_dir="$(mktemp -d)"
  "$fn" "$OLD_START_SH" "$old_dir" "pre-fix (origin/main)"
  "$fn" "$NEW_START_SH" "$new_dir" "post-fix (working tree)"
  rm -rf "$old_dir" "$new_dir"
}

check() {
  # check LABEL CONDITION_DESCRIPTION ACTUAL EXPECTED
  local label="$1" desc="$2" actual="$3" expected="$4"
  if [ "$actual" = "$expected" ]; then
    echo "  PASS [$label] $desc (got: $actual)"
  else
    echo "  FAIL [$label] $desc (expected: $expected, got: $actual)"
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
  fi
}

# =============================================================================
# Test 1 — a malformed .env line is refused, not silently accepted.
# =============================================================================
test_malformed_line() {
  local src="$1" d="$2" label="$3"
  cd "$d" || exit 2
  printf 'GOOD=value\nthis is not a valid assignment\n' > .env

  env_fragment "$src" > loader.sh
  ( set -e; source loader.sh ) > run.log 2>&1
  local rc=$?

  if [ "$label" = 'pre-fix (origin/main)' ]; then
    # Defect: the old `export $(grep -v '^#' .env | xargs)` never validates
    # anything, so the malformed line is silently accepted (rc 0) instead of
    # being refused.
    check "$label" "malformed line silently accepted (the bug)" "$rc" "0"
  else
    check "$label" "malformed line is refused (exit 1)" "$rc" "1"
    if grep -q "malformed" run.log; then
      echo "  PASS [$label] error message names the problem"
    else
      echo "  FAIL [$label] error message does not mention 'malformed'"
      TOTAL_FAIL=$((TOTAL_FAIL + 1))
    fi
  fi
}

# =============================================================================
# Test 2 — a value is never re-split or glob-expanded (word-splitting +
# pathname-expansion safety). Reproduces the exact injection: a value
# containing a space gets truncated/split, and a bare `*` value gets
# replaced by a matching filename already sitting in the directory.
# =============================================================================
test_split_and_glob_safety() {
  local src="$1" d="$2" label="$3"
  cd "$d" || exit 2
  printf 'FOO=bar baz\nWILD=*\n' > .env
  # A file whose name matches the glob pattern the unquoted WILD=* value
  # would expand to, if the shell is allowed to glob it.
  touch 'WILD=attacker-controlled-value'

  env_fragment "$src" > loader.sh
  # A valid DATABASE_URL is provided so this test isolates word-split/glob
  # behavior from Test 3's separate DATABASE_URL check (present in the same
  # fragment for the post-fix file).
  ( set -e; export DATABASE_URL='postgresql://test:test@localhost:5433/test'; source loader.sh; echo "FOO=[$FOO]"; echo "WILD=[$WILD]" ) > run.log 2>&1
  local rc=$?
  local foo_line wild_line
  foo_line="$(grep '^FOO=' run.log || true)"
  wild_line="$(grep '^WILD=' run.log || true)"

  if [ "$label" = 'pre-fix (origin/main)' ]; then
    # Defect: FOO's space splits it into a truncated value plus a spurious
    # extra exported name, and WILD's bare `*` gets glob-expanded to the
    # unrelated file sitting in the directory instead of staying literal.
    check "$label" "FOO value is corrupted by word-splitting (the bug)" "$foo_line" "FOO=[bar]"
    check "$label" "WILD is glob-expanded to the attacker's filename (the bug)" "$wild_line" "WILD=[attacker-controlled-value]"
  else
    check "$label" "FOO keeps its embedded space intact" "$foo_line" "FOO=[bar baz]"
    check "$label" "WILD stays the literal '*', not glob-expanded" "$wild_line" "WILD=[*]"
  fi
}

# =============================================================================
# Test 3 — invalid/nonexistent DB default is gone; DATABASE_URL is now
# required, and a real value passes through untouched.
# =============================================================================
test_database_url_default() {
  local src="$1" d="$2" label="$3"
  cd "$d" || exit 2
  rm -f .env .env.local
  unset DATABASE_URL 2>/dev/null || true

  env_fragment "$src" > loader.sh
  ( set -e; unset DATABASE_URL; source loader.sh; echo "DATABASE_URL=[${DATABASE_URL:-}]" ) > run.log 2>&1
  local rc=$?

  if [ "$label" = 'pre-fix (origin/main)' ]; then
    # Defect: silently falls back to a nonexistent gateway/xdc_gateway
    # user/db instead of failing.
    check "$label" "unset DATABASE_URL silently defaults to the invalid gateway/xdc_gateway URL (the bug)" "$rc" "0"
    if grep -q 'xdc_gateway' run.log; then
      echo "  PASS [$label] confirmed: falls back to the invalid xdc_gateway URL"
    else
      echo "  FAIL [$label] expected the invalid xdc_gateway default in output"
      TOTAL_FAIL=$((TOTAL_FAIL + 1))
    fi
  else
    check "$label" "unset DATABASE_URL is refused (exit 1), no invalid default" "$rc" "1"
    # Confirm no active (non-comment) fallback assignment resurrects the
    # invalid gateway/xdc_gateway URL — explanatory prose about the old bug
    # is fine and expected; a live `DATABASE_URL=...gateway...` assignment
    # is not.
    if grep -Ev '^\s*#' "$src" | grep -q 'xdc_gateway'; then
      echo "  FAIL [$label] an active DATABASE_URL assignment still references xdc_gateway"
      TOTAL_FAIL=$((TOTAL_FAIL + 1))
    else
      echo "  PASS [$label] no active fallback assignment references the invalid xdc_gateway URL"
    fi
  fi
}

# =============================================================================
# Test 4 — a failed `npm run build` must abort before `npm start` ever runs.
# =============================================================================
test_build_failure_is_fatal() {
  local src="$1" d="$2" label="$3"
  cd "$d" || exit 2
  mkdir -p bin
  cat > bin/npm <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "run build" ]; then
  echo "simulated build failure" >&2
  exit 7
fi
if [ "$1" = "start" ]; then
  echo "REAL NEXT START RAN" > started.marker
  exit 0
fi
exit 0
EOF
  chmod +x bin/npm
  rm -f started.marker

  build_fragment "$src" > build.sh
  ( set -e; PATH="$d/bin:$PATH"; MODE=prod; PORT=3005; source build.sh ) > run.log 2>&1
  local rc=$?
  local started="absent"
  [ -f started.marker ] && started="PRESENT"

  if [ "$label" = 'pre-fix (origin/main)' ]; then
    # Defect: `npm run build 2>/dev/null || true` swallows the failure and
    # `npm start` runs anyway on a broken build.
    check "$label" "npm start runs anyway after a failed build (the bug)" "$started" "PRESENT"
  else
    check "$label" "script exits non-zero on build failure" "$rc" "1"
    check "$label" "npm start never runs after a failed build" "$started" "absent"
  fi
}

# =============================================================================
# Test 5 — a build that reports success but never wrote .next/BUILD_ID
# (the #776 failure mode) must also abort before `npm start`.
# =============================================================================
test_missing_build_id_is_fatal() {
  local src="$1" d="$2" label="$3"
  cd "$d" || exit 2
  mkdir -p bin
  cat > bin/npm <<'EOF'
#!/usr/bin/env bash
if [ "$1 $2" = "run build" ]; then
  # Reports success, but (like a build killed mid-write) never writes
  # .next/BUILD_ID.
  exit 0
fi
if [ "$1" = "start" ]; then
  echo "REAL NEXT START RAN" > started.marker
  exit 0
fi
exit 0
EOF
  chmod +x bin/npm
  rm -f started.marker
  rm -rf .next

  build_fragment "$src" > build.sh
  ( set -e; PATH="$d/bin:$PATH"; MODE=prod; PORT=3005; source build.sh ) > run.log 2>&1
  local rc=$?
  local started="absent"
  [ -f started.marker ] && started="PRESENT"

  if [ "$label" = 'pre-fix (origin/main)' ]; then
    check "$label" "npm start runs even though BUILD_ID was never written (the bug)" "$started" "PRESENT"
  else
    check "$label" "script exits non-zero when BUILD_ID is missing" "$rc" "1"
    check "$label" "npm start never runs when BUILD_ID is missing" "$started" "absent"
  fi
}

run_case "Test 1: malformed .env line"        test_malformed_line
run_case "Test 2: word-split / glob safety"   test_split_and_glob_safety
run_case "Test 3: invalid DB default"         test_database_url_default
run_case "Test 4: build failure is fatal"     test_build_failure_is_fatal
run_case "Test 5: missing BUILD_ID is fatal"  test_missing_build_id_is_fatal

rm -f "$OLD_START_SH"

echo ""
if [ "$TOTAL_FAIL" -eq 0 ]; then
  echo "ALL CHECKS BEHAVED AS EXPECTED (pre-fix reproduces each defect, post-fix closes it)"
  exit 0
else
  echo "$TOTAL_FAIL check(s) did not behave as expected"
  exit 1
fi
