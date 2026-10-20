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

echo "== Test 3: host health from fixture /proc and /sys (#1170 #1179 #1180 #1181 #1182 #1184) =="
FIX="$(mktemp -d)"
mkdir -p "$FIX/proc/pressure" "$FIX/proc/net" "$FIX/proc/sys/fs" "$FIX/proc/sys/net/netfilter" "$FIX/sys/class/hwmon/hwmon0" "$FIX/sys/devices/system/edac/mc/mc0"
printf 'cpu 1 2\nbtime 1700000000\n' > "$FIX/proc/stat"
echo '12345.67 99.0' > "$FIX/proc/uptime"
echo 'some avg10=42.25 avg60=0.00 avg300=0.00 total=1' > "$FIX/proc/pressure/io"
echo '2.50 1.75 1.00 1/200 999' > "$FIX/proc/loadavg"
printf 'SwapTotal: 1000 kB\nSwapFree: 750 kB\n' > "$FIX/proc/meminfo"
echo 'oom_kill 2' > "$FIX/proc/vmstat"
printf '500\t0\t10000\n' > "$FIX/proc/sys/fs/file-nr"; echo 10000 > "$FIX/proc/sys/fs/file-max"
echo 800 > "$FIX/proc/sys/net/netfilter/nf_conntrack_count"; echo 1000 > "$FIX/proc/sys/net/netfilter/nf_conntrack_max"
echo 71500 > "$FIX/sys/class/hwmon/hwmon0/temp1_input"
echo 3 > "$FIX/sys/devices/system/edac/mc/mc0/ue_count"
printf 'md1 : active raid1 sdc1[0]\n      1048512 blocks [2/1] [U_]\n' > "$FIX/proc/mdstat"
hh_json=$(
    export SKYNET_CONF="/nonexistent/skynet.conf" HH_PROC="$FIX/proc" HH_SYS="$FIX/sys" HH_STATE="$FIX/prev" XDCNET_DATADIR=/
    source "$AGENT"; set +e
    collect_host_health
)
hh_check() { # jq filter, description
    if [[ "$(echo "$hh_json" | jq -r "$1" 2>/dev/null)" == "true" ]]; then pass "$2"; else fail "$2: $hh_json"; fi
}
hh_check '.boot_time == 1700000000' "boot_time from /proc/stat btime"
hh_check '.saturation.psi_io_some_pct == 42.25 and .saturation.load1 == 2.5 and .saturation.swap_used_pct == 25' "PSI, load, swap"
hh_check '.network.conntrack_used_pct == 80 and .network.fd_used_pct == 5' "conntrack and fd headroom"
hh_check '.hardware.temp_max_c == 71.5 and .hardware.ecc_uncorrectable == 3 and .hardware.raid_degraded == 1' "temperature, ECC, RAID"
hh_check '(.saturation | has("psi_cpu_some_pct")) | not' "unmeasured PSI source is omitted, not zero"
rm -rf "$FIX"

echo "== Test 4: HMAC signature matches the server scheme (#1152) =="
# Vector from the server's signIngestRequest('s3cret','POST','/api/v1/nodes/heartbeat','1700000000','{"a":1}')
body_hash=$(printf '%s' '{"a":1}' | openssl dgst -sha256 -hex | awk '{print $NF}')
sig=$(printf '%s\n%s\n%s\n%s' POST /api/v1/nodes/heartbeat 1700000000 "$body_hash" | openssl dgst -sha256 -hmac s3cret -hex | awk '{print $NF}')
if [[ "$sig" == "f98239099df9649832312721f229a8b7af7d3573f1e2dfe68a631b0b2fc15ba7" ]]; then
    pass "openssl signature equals server vector"
else
    fail "signature mismatch: $sig"
fi
CURL_ARGS_FILE="$(mktemp)"
(
    export SKYNET_CONF="/nonexistent/skynet.conf" SKYNET_API_URL="https://d.example.com/api/v1" XDCNET_SIGNING_SECRET=s3cret
    source "$AGENT"; set +e
    api_call POST "/nodes/heartbeat" '{"a":1}' >/dev/null
)
if grep -q "X-Skynet-Signature: [0-9a-f]\{64\}" "$CURL_ARGS_FILE" && grep -q "X-Skynet-Timestamp: [0-9]" "$CURL_ARGS_FILE"; then
    pass "api_call adds signature headers when XDCNET_SIGNING_SECRET is set"
else
    fail "signature headers missing: $(cat "$CURL_ARGS_FILE")"
fi
rm -f "$CURL_ARGS_FILE"
CURL_ARGS_FILE="$(mktemp)"
(
    export SKYNET_CONF="/nonexistent/skynet.conf" SKYNET_API_URL="https://d.example.com/api/v1"
    unset XDCNET_SIGNING_SECRET
    source "$AGENT"; set +e
    api_call POST "/nodes/heartbeat" '{"a":1}' >/dev/null
)
if grep -q "X-Skynet-Signature" "$CURL_ARGS_FILE"; then fail "must not sign without a secret"; else pass "unsigned without a secret"; fi
rm -f "$CURL_ARGS_FILE"

echo
if [[ "$failures" -eq 0 ]]; then
    echo "All tests passed."
    exit 0
else
    echo "$failures test(s) failed."
    exit 1
fi
