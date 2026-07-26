#!/usr/bin/env bash
#
# agent.test.sh — regression test for issue #418
#
# inject_peers() must fetch peers from:
#   ${SKYNET_API}/${SKYNET_API_VERSION}/peers/healthy   (SKYNET_API_VERSION defaults to v1)
#
# curl is mocked so no network access is needed.
#
# Usage: ./agent.test.sh

set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT="${TEST_DIR}/agent.sh"

failures=0
CURL_ARGS_FILE=""

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; failures=$((failures + 1)); }

# agent.sh is self-contained and defines its own log/warn/err helpers;
# stub them anyway so this test stays quiet if that ever changes.
log()  { :; }
warn() { :; }
err()  { :; }

# Mock curl: record every invocation and return canned responses.
curl() {
    printf '%s\n' "$*" >> "$CURL_ARGS_FILE"
    case "$*" in
        *peers/healthy*)
            echo '{"peers":[{"enode":"enode://abc@1.2.3.4:30303"}]}'
            ;;
        *admin_addPeer*)
            echo '{"result":true}'
            ;;
    esac
    return 0
}

# Source agent.sh and run inject_peers in a subshell so env/set changes stay isolated.
run_inject_peers() {
    local api_url="$1" api_version="${2:-}"
    CURL_ARGS_FILE="$(mktemp)"
    (
        unset SKYNET_API_VERSION
        export SKYNET_API_URL="$api_url"
        export SKYNET_CONF="/nonexistent/skynet.conf"  # never read host config
        [[ -n "$api_version" ]] && export SKYNET_API_VERSION="$api_version"
        # shellcheck source=agent.sh
        source "$AGENT"
        set +e  # agent.sh enables -euo pipefail; assertions are manual
        inject_peers "http://127.0.0.1:8545" >/dev/null 2>&1
    )
}

echo "== Test 1: default API version (v1) =="
run_inject_peers "https://dashboard.example.com/api"
if grep -qF "https://dashboard.example.com/api/v1/peers/healthy?limit=20" "$CURL_ARGS_FILE"; then
    pass "calls \${SKYNET_API}/v1/peers/healthy by default"
else
    fail "expected /api/v1/peers/healthy, got: $(cat "$CURL_ARGS_FILE")"
fi
if grep -qF "admin_addPeer" "$CURL_ARGS_FILE"; then
    pass "fetched enode is injected via admin_addPeer"
else
    fail "admin_addPeer was never called: $(cat "$CURL_ARGS_FILE")"
fi
rm -f "$CURL_ARGS_FILE"

echo "== Test 2: SKYNET_API_VERSION override (v2) =="
run_inject_peers "https://dashboard.example.com/api" "v2"
if grep -qF "https://dashboard.example.com/api/v2/peers/healthy?limit=20" "$CURL_ARGS_FILE"; then
    pass "honors SKYNET_API_VERSION override"
else
    fail "expected /api/v2/peers/healthy, got: $(cat "$CURL_ARGS_FILE")"
fi
rm -f "$CURL_ARGS_FILE"

echo
if [[ "$failures" -eq 0 ]]; then
    echo "All tests passed."
    exit 0
else
    echo "$failures test(s) failed."
    exit 1
fi
