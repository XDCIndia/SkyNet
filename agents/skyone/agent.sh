#!/usr/bin/env bash

#==============================================================================
# XDC SkyNet Agent — Auto-register + push heartbeats to XDC SkyNet Platform
# (self-contained: no external sourced files required)
#
# Usage:
#   ./agent.sh                    # Run once (heartbeat)
#   ./agent.sh --register         # Force re-registration
#   ./agent.sh --daemon           # Run as daemon (every 30s)
#   ./agent.sh --install          # Install as systemd service + cron
#
# Config: /etc/xdc-node/skynet.conf
# State:  ${XDC_STATE_DIR}/skynet.json (default: /root/xdcchain/.state/skynet.json)
#==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

#==============================================================================
# Logging + RPC helpers
# (previously expected from the nonexistent scripts/lib/common.sh — issue #450)
#==============================================================================
log()  { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
warn() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] WARN:  $*" >&2; }
err()  { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] ERROR: $*" >&2; }

# Convert a hex quantity (0x-prefixed) to decimal; null/empty/invalid -> 0
hex_to_dec() {
    local hex="${1:-0x0}"
    hex="${hex#0x}"
    hex="${hex#0X}"
    if [[ -z "$hex" || "$hex" == "null" || ! "$hex" =~ ^[0-9a-fA-F]+$ ]]; then
        echo "0"
    else
        echo $((16#${hex}))
    fi
}

# JSON-RPC call against the local node. Params must be a JSON array (default []).
rpc_call() {
    local method="$1"
    local params="${2:-[]}"
    local payload
    payload=$(jq -nc --arg m "$method" --argjson p "$params" \
        '{jsonrpc:"2.0",method:$m,params:$p,id:1}' 2>/dev/null) \
        || payload=$(jq -nc --arg m "$method" '{jsonrpc:"2.0",method:$m,params:[],id:1}')
    curl -s -m 10 -X POST "$RPC_URL" \
        -H "Content-Type: application/json" \
        -d "$payload" 2>/dev/null || echo '{"error":"connection_failed"}'
}

# Print a valid JSON number, falling back to a default (0) for non-numeric input
json_num() {
    local v="${1:-}" d="${2:-0}"
    if [[ "$v" =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; then
        echo "$v"
    else
        echo "$d"
    fi
}

# Initialize DETECT_* globals (populated by detect_environment)
DETECT_ENODE=""
DETECT_IPV4=""
DETECT_IPV6=""

#==============================================================================
# Configuration
#==============================================================================
CONF_FILE="${SKYNET_CONF:-/etc/xdc-node/skynet.conf}"
XDC_STATE_DIR="${XDC_STATE_DIR:-${XDC_DATA:-/root/xdcchain}/.state}"
STATE_FILE="${SKYNET_STATE:-${XDC_STATE_DIR}/skynet.json}"
RPC_URL="${XDC_RPC_URL:-http://127.0.0.1:8545}"
SKYNET_API="${SKYNET_API_URL:-https://skynet.xdcindia.com/api}"
SKYNET_API_KEY="${SKYNET_API_KEY:-}"
SKYNET_API_VERSION="${SKYNET_API_VERSION:-v1}"
NODE_NAME="${NODE_NAME:-$(hostname)}"
NODE_ROLE="${NODE_ROLE:-fullnode}"
HEARTBEAT_INTERVAL=30

# Load config file if exists
if [[ -f "$CONF_FILE" ]]; then
    # shellcheck source=/dev/null
    source "$CONF_FILE"
    # Re-evaluate after config load (config may set XDC_RPC_URL, SKYNET_API_URL, etc.)
    RPC_URL="${XDC_RPC_URL:-$RPC_URL}"
    SKYNET_API="${SKYNET_API_URL:-$SKYNET_API}"
    SKYNET_API_KEY="${SKYNET_API_KEY:-}"
    SKYNET_API_VERSION="${SKYNET_API_VERSION:-v1}"
    NODE_NAME="${NODE_NAME:-$(hostname)}"
    NODE_ROLE="${NODE_ROLE:-fullnode}"
fi

# State
NODE_ID=""
API_KEY=""

#==============================================================================
# Helpers
#==============================================================================


api_call() {
    local method=$1
    local endpoint=$2
    local data=${3:-}
    local auth_key="${API_KEY:-$SKYNET_API_KEY}"
    
    local args=(-s -m 15 -X "$method" "${SKYNET_API}${endpoint}" -H "Content-Type: application/json")
    [[ -n "$auth_key" ]] && args+=(-H "Authorization: Bearer ${auth_key}")
    [[ -n "$data" ]] && args+=(-d "$data")
    # #1152: opt-in HMAC request signing, matches dashboard/lib/ingest/request-guard.ts
    if [[ -n "${XDCNET_SIGNING_SECRET:-}" ]] && command -v openssl >/dev/null 2>&1; then
        local sig_ts sig_path sig_body_hash sig
        sig_ts=$(date +%s)
        sig_path="${SKYNET_API}${endpoint}"
        sig_path="${sig_path#*://}"; sig_path="/${sig_path#*/}"; sig_path="${sig_path%%\?*}"
        sig_body_hash=$(printf '%s' "$data" | openssl dgst -sha256 -hex | awk '{print $NF}')
        sig=$(printf '%s\n%s\n%s\n%s' "$(printf '%s' "$method" | tr '[:lower:]' '[:upper:]')" "$sig_path" "$sig_ts" "$sig_body_hash" \
            | openssl dgst -sha256 -hmac "$XDCNET_SIGNING_SECRET" -hex | awk '{print $NF}')
        args+=(-H "X-Skynet-Timestamp: ${sig_ts}" -H "X-Skynet-Signature: ${sig}")
    fi

    curl "${args[@]}" 2>/dev/null || echo '{"error":"connection_failed"}'
}

#==============================================================================
# State Management
#==============================================================================
load_state() {
    if [[ -f "$STATE_FILE" ]]; then
        NODE_ID=$(jq -r '.nodeId // ""' "$STATE_FILE" 2>/dev/null || echo "")
        API_KEY=$(jq -r '.apiKey // ""' "$STATE_FILE" 2>/dev/null || echo "")
    fi
}

save_state() {
    mkdir -p "$(dirname "$STATE_FILE")"
    jq -n \
        --arg nodeId "$NODE_ID" \
        --arg apiKey "$API_KEY" \
        --arg nodeName "$NODE_NAME" \
        --arg registeredAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --arg rpcUrl "$RPC_URL" \
        --arg apiUrl "$SKYNET_API" \
        '{nodeId: $nodeId, apiKey: $apiKey, nodeName: $nodeName,
          registeredAt: $registeredAt, rpcUrl: $rpcUrl, apiUrl: $apiUrl}' \
        > "$STATE_FILE"
    chmod 600 "$STATE_FILE"
}

#==============================================================================
# Auto-Detection
#==============================================================================
detect_node_info() {
    # Detect location via ipwho.is (free, no key needed, HTTPS).
    #
    # This used to call http://ip-api.com/json/ in plaintext. ip-api.com's
    # free JSON endpoint does not support HTTPS at all (both ip-api.com and
    # pro.ip-api.com return 403 Forbidden over TLS without a paid plan), so
    # simply swapping the scheme on that host would have broken geolocation
    # entirely. ipwho.is offers an equivalent free, keyless lookup that
    # actually serves over HTTPS, so we moved to it instead.
    #
    # Any failure here (DNS/network error, timeout, non-2xx status, or a
    # malformed/non-JSON body) must fall back to an empty object so every
    # DETECT_* field below degrades to its safe default — this must never
    # crash or block agent startup/registration.
    local geo
    geo=$(curl -sf -m 5 "https://ipwho.is/?fields=success,city,country_code,latitude,longitude,connection" 2>/dev/null || echo '{}')
    echo "$geo" | jq -e . >/dev/null 2>&1 || geo='{}'

    DETECT_CITY=$(echo "$geo" | jq -r '.city // "Unknown"')
    DETECT_COUNTRY=$(echo "$geo" | jq -r '.country_code // "XX"')
    DETECT_LAT=$(echo "$geo" | jq -r '.latitude // 0')
    DETECT_LNG=$(echo "$geo" | jq -r '.longitude // 0')
    DETECT_ISP=$(echo "$geo" | jq -r '.connection.isp // "Unknown"')
    
    # Detect client version and type
    local node_info
    node_info=$(rpc_call "admin_nodeInfo")
    DETECT_VERSION=$(echo "$node_info" | jq -r '.result.name // "Unknown"')
    DETECT_ENODE=$(echo "$node_info" | jq -r '.result.enode // ""')
    
    # Detect client type from version string
    DETECT_CLIENT_TYPE="unknown"
    if echo "$DETECT_VERSION" | grep -qi "XDC\|XDPoS"; then
        DETECT_CLIENT_TYPE="XDC"
    elif echo "$DETECT_VERSION" | grep -qi "reth"; then
        DETECT_CLIENT_TYPE="reth"
    elif echo "$DETECT_VERSION" | grep -qi "erigon"; then
        DETECT_CLIENT_TYPE="erigon"
    elif echo "$DETECT_VERSION" | grep -qi "nethermind"; then
        DETECT_CLIENT_TYPE="nethermind"
    elif echo "$DETECT_VERSION" | grep -qi "geth\|go-ethereum"; then
        DETECT_CLIENT_TYPE="geth"
    fi
    
    # Detect OS information
    DETECT_OS_TYPE=$(uname -s)
    DETECT_OS_RELEASE=$(cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d'"' -f2 || echo "Unknown")
    DETECT_OS_ARCH=$(uname -m)
    DETECT_KERNEL=$(uname -r)
    
    # Get public IPs
    DETECT_IPV4=$(curl -s -4 --max-time 2 https://ifconfig.me 2>/dev/null || curl -s -4 --max-time 2 https://api.ipify.org 2>/dev/null || echo "")
    DETECT_IPV6=$(curl -s -6 --max-time 2 https://ifconfig6.me 2>/dev/null || curl -s -6 --max-time 2 https://api6.ipify.org 2>/dev/null || echo "")
    
    # Replace internal/container IPs in enode with public IP for peer discovery
    if [[ -n "$DETECT_ENODE" && -n "$DETECT_IPV4" ]]; then
        local port="${DETECT_ENODE##*:}"
        local prefix="${DETECT_ENODE%%@*}"
        DETECT_ENODE="${prefix}@${DETECT_IPV4}:${port}"
        log "📡 Public enode: ${DETECT_ENODE:0:80}..."
    fi
    
    # Detect if masternode with detailed node type
    local coinbase
    coinbase=$(rpc_call "eth_coinbase" | jq -r '.result // "0x0"')
    DETECT_COINBASE="$coinbase"
    DETECT_IS_MASTERNODE=false
    DETECT_NODE_TYPE="fullnode"
    
    if [[ "$coinbase" != "0x0" && "$coinbase" != "0x0000000000000000000000000000000000000000" && "$coinbase" != "null" ]]; then
        # Check if coinbase is a candidate
        local is_candidate=false
        local encoded_addr="${coinbase:2}"
        while [[ ${#encoded_addr} -lt 64 ]]; do
            encoded_addr="0${encoded_addr}"
        done
        local call_data="0x2d5b6ebf${encoded_addr}"
        
        local candidate_check
        candidate_check=$(rpc_call "eth_call" "[{\"to\":\"0x0000000000000000000000000000000000000088\",\"data\":\"${call_data}\"},\"latest\"]")
        if [[ "$(echo "$candidate_check" | jq -r '.result // "0x0"')" == "0x0000000000000000000000000000000000000000000000000000000000000001" ]]; then
            is_candidate=true
        fi
        
        # Check if in active masternode set
        local mn_check
        mn_check=$(rpc_call "XDPoS_getMasternodesByNumber" '["latest"]')
        local in_active_set=false
        if echo "$mn_check" | jq -r '.result[]?' 2>/dev/null | grep -qi "${coinbase#0x}"; then
            DETECT_IS_MASTERNODE=true
            in_active_set=true
        fi
        
        # Determine node type
        if [[ "$is_candidate" == "true" ]]; then
            if [[ "$in_active_set" == "true" ]]; then
                DETECT_NODE_TYPE="masternode"
                NODE_ROLE="masternode"
            else
                DETECT_NODE_TYPE="standby"
                NODE_ROLE="standby"
            fi
        else
            DETECT_NODE_TYPE="fullnode"
        fi
    fi
    
    # Detect Docker or native
    DETECT_RUNTIME="native"
    if [[ -f /.dockerenv ]] || grep -q docker /proc/1/cgroup 2>/dev/null; then
        DETECT_RUNTIME="docker"
    elif docker ps --format '{{.Names}}' 2>/dev/null | grep -qi xdc; then
        DETECT_RUNTIME="docker-host"
    fi
}

#==============================================================================
# Security Detection
#==============================================================================
detect_security() {
    local score=100
    local issues=""
    local warnings=""
    
    # Check SSH port
    local ssh_port=""
    if [[ -f /etc/ssh/sshd_config ]]; then
        ssh_port=$(grep -E "^Port " /etc/ssh/sshd_config 2>/dev/null | awk '{print $2}')
    fi
    if [[ "$ssh_port" == "22" || -z "$ssh_port" ]]; then
        score=$((score - 10))
        issues="${issues}ssh_default_port,"
        warnings="${warnings}SSH running on default port 22 — Change to non-standard port
"
    fi
    
    # Check root login
    local root_login=""
    if [[ -f /etc/ssh/sshd_config ]]; then
        root_login=$(grep -E "^PermitRootLogin" /etc/ssh/sshd_config 2>/dev/null | awk '{print $2}')
    fi
    if [[ "$root_login" != "no" && "$root_login" != "prohibit-password" ]]; then
        score=$((score - 10))
        issues="${issues}root_login_enabled,"
        warnings="${warnings}Root login via SSH is enabled — Disable in /etc/ssh/sshd_config
"
    fi
    
    # Check UFW
    if ! command -v ufw &>/dev/null || ! ufw status 2>/dev/null | grep -q "Status: active"; then
        score=$((score - 15))
        issues="${issues}no_firewall,"
        warnings="${warnings}No active firewall (UFW) — Install and enable UFW
"
    else
        warnings="${warnings}✅ Firewall active (UFW)
"
    fi
    
    # Check fail2ban
    if ! systemctl is-active fail2ban &>/dev/null 2>&1 && ! service fail2ban status &>/dev/null 2>&1; then
        score=$((score - 10))
        issues="${issues}no_fail2ban,"
        warnings="${warnings}Fail2ban is not running — Install fail2ban to protect against brute force
"
    else
        warnings="${warnings}✅ Fail2ban running
"
    fi
    
    # Check unattended upgrades
    if ! dpkg -l unattended-upgrades 2>/dev/null | grep -q "^ii"; then
        score=$((score - 5))
        issues="${issues}no_auto_updates,"
        warnings="${warnings}Unattended upgrades not installed — Enable automatic security updates
"
    fi
    
    # Check RPC exposure (check common RPC ports)
    if command -v ss &>/dev/null; then
        if ss -tlnp 2>/dev/null | grep -E ":(8545|8989|30303)" | grep -q "0\.0\.0\.0"; then
            score=$((score - 15))
            issues="${issues}rpc_exposed,"
            warnings="${warnings}RPC API exposed to all interfaces (0.0.0.0) — Bind to 127.0.0.1 only
"
        fi
    elif command -v netstat &>/dev/null; then
        if netstat -tlnp 2>/dev/null | grep -E ":(8545|8989|30303)" | grep -q "0\.0\.0\.0"; then
            score=$((score - 15))
            issues="${issues}rpc_exposed,"
            warnings="${warnings}RPC API exposed to all interfaces (0.0.0.0) — Bind to 127.0.0.1 only
"
        fi
    fi
    
    # Check Docker root
    if command -v docker &>/dev/null; then
        if docker info 2>/dev/null | grep -q "Root Dir.*var/lib/docker"; then
            score=$((score - 5))
            issues="${issues}docker_root,"
            warnings="${warnings}Docker running as root — Consider rootless Docker mode
"
        fi
    fi
    
    # Trim trailing comma from issues
    issues="${issues%,}"
    
    jq -nc \
        --argjson score "$score" \
        --arg issues "$issues" \
        --arg warnings "$(printf '%s' "$warnings" | base64 -w 0)" \
        '{score: $score, issues: $issues, warnings: $warnings}'
}

#==============================================================================
# Registration
#==============================================================================
register_node() {
    log "Registering node '$NODE_NAME' with XDC SkyNet..."
    
    detect_node_info
    
    local host
    host=$(curl -s -m 5 ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')

    # Detect chain id for registration so private chains get the right chain_id
    local reg_chain_id_hex reg_chain_id
    reg_chain_id_hex=$(rpc_call "eth_chainId" | jq -r '.result // "0x0"')
    reg_chain_id=$(hex_to_dec "$reg_chain_id_hex" 2>/dev/null || echo "0")
    [[ -z "$reg_chain_id" || "$reg_chain_id" == "0" ]] && reg_chain_id=""
    
    # Build registration payload safely with jq (no raw string interpolation)
    local payload
    payload=$(jq -n \
        --arg name "$NODE_NAME" \
        --arg host "$host" \
        --arg role "$NODE_ROLE" \
        --argjson chainId "${reg_chain_id:-null}" \
        --arg rpcUrl "$RPC_URL" \
        --arg city "$DETECT_CITY" \
        --arg country "$DETECT_COUNTRY" \
        --argjson lat "$(json_num "$DETECT_LAT")" \
        --argjson lng "$(json_num "$DETECT_LNG")" \
        --arg runtime "$DETECT_RUNTIME" \
        --arg version "$DETECT_VERSION" \
        --arg clientType "$DETECT_CLIENT_TYPE" \
        --arg nodeType "$DETECT_NODE_TYPE" \
        --arg ipv4 "$DETECT_IPV4" \
        --arg ipv6 "$DETECT_IPV6" \
        --arg osType "$DETECT_OS_TYPE" \
        --arg osRelease "$DETECT_OS_RELEASE" \
        --arg osArch "$DETECT_OS_ARCH" \
        --arg osKernel "$DETECT_KERNEL" \
        --arg coinbase "$DETECT_COINBASE" \
        '{
            name: $name,
            host: $host,
            role: $role,
            chainId: $chainId,
            rpcUrl: $rpcUrl,
            location: {city: $city, country: $country, lat: $lat, lng: $lng},
            tags: [$runtime, "auto-registered"],
            version: $version,
            clientType: $clientType,
            nodeType: $nodeType,
            ipv4: $ipv4,
            ipv6: $ipv6,
            os: {type: $osType, release: $osRelease, arch: $osArch, kernel: $osKernel},
            coinbase: $coinbase
        }')
    
    local response
    response=$(api_call POST "/nodes/register" "$payload")
    
    if echo "$response" | jq -e '.nodeId' >/dev/null 2>&1; then
        NODE_ID=$(echo "$response" | jq -r '.nodeId')
        API_KEY=$(echo "$response" | jq -r '.apiKey')
        save_state
        log "✅ Registered! nodeId=$NODE_ID"
        return 0
    else
        local error_msg
        error_msg=$(echo "$response" | jq -r '.error // "Unknown error"')
        err "Registration failed: $error_msg"
        
        # If node already exists, try to get existing ID
        if [[ "$error_msg" == *"already exists"* || "$error_msg" == *"duplicate"* ]]; then
            warn "Node may already be registered. Use --register to force re-registration."
        fi
        return 1
    fi
}

#==============================================================================
# Host health (#1170 #1179 #1180 #1181 #1182 #1184)
#
# Emits the heartbeat "hostHealth" object (same fields as agent/hosthealth.go).
# Contract: an unmeasurable signal is OMITTED, never zero-filled, and nothing
# here may fail the heartbeat. Opt out with SKYNET_HOST_HEALTH=false.
# /proc and /sys roots are overridable (HH_PROC / HH_SYS) so tests can use fixtures.
#==============================================================================
HH_PROC="${HH_PROC:-/proc}"
HH_SYS="${HH_SYS:-/sys}"
HH_STATE="${HH_STATE:-${XDC_STATE_DIR}/hosthealth.prev}"

# hh_emit KEY VALUE — print "KEY=VALUE" only when VALUE is non-empty.
# Strings are prefixed with "@" via hh_emit_s so jq keeps them as strings.
hh_emit()   { [[ -n "${2:-}" ]] && printf '%s=%s\n' "$1" "$2"; return 0; }
hh_emit_s() { [[ -n "${2:-}" ]] && printf '%s=@%s\n' "$1" "$2"; return 0; }

hh_prev_get() { # KEY -> previous value or empty
    [[ -f "$HH_STATE" ]] && awk -F= -v k="$1" '$1==k{print $2}' "$HH_STATE" 2>/dev/null | tail -1
    return 0
}

collect_host_health() {
    [[ "${SKYNET_HOST_HEALTH:-true}" == "false" ]] && { echo '{}'; return 0; }
    local now; now=$(date +%s)
    local cur="" f p_t
    mkdir -p "$(dirname "$HH_STATE")" 2>/dev/null || true
    local datadir="${XDCNET_DATADIR:-${XDC_DATA:-/root/xdcchain}}"
    [[ -d "$datadir" ]] || datadir="/"

    {
        # boot / uptime (#1181 scope: unexpected-reboot detection)
        hh_emit boot_time "$(awk '/^btime /{print $2}' "$HH_PROC/stat" 2>/dev/null)"
        hh_emit uptime_sec "$(awk '{print $1}' "$HH_PROC/uptime" 2>/dev/null)"
        [[ -e "${XDCNET_MAINTENANCE_FILE:-/var/lib/xdcnet-agent/maintenance}" ]] && echo "planned_maintenance=true"

        # saturation (#1179)
        for r in cpu io memory; do
            hh_emit "saturation.psi_${r}_some_pct" "$(awk '$1=="some"{sub("avg10=","",$2); print $2}' "$HH_PROC/pressure/$r" 2>/dev/null)"
        done
        read -r l1 l5 _ < "$HH_PROC/loadavg" 2>/dev/null || true
        hh_emit saturation.load1 "${l1:-}"; hh_emit saturation.load5 "${l5:-}"
        hh_emit saturation.swap_used_pct "$(awk '/^SwapTotal:/{t=$2} /^SwapFree:/{f=$2} END{if(t!="") printf "%.2f", (t>0)?(t-f)/t*100:0}' "$HH_PROC/meminfo" 2>/dev/null)"
        local oom prev_oom
        oom=$(awk '$1=="oom_kill"{print $2}' "$HH_PROC/vmstat" 2>/dev/null)
        prev_oom=$(hh_prev_get oom)
        [[ -n "$oom" && -n "$prev_oom" && "$oom" -ge "$prev_oom" ]] && hh_emit saturation.oom_kills_delta "$((oom - prev_oom))"
        [[ -n "$oom" ]] && cur+="oom=$oom"$'\n'

        # filesystem holding the datadir + its block device (#1180, #1179 IO)
        local mnt src opts dev
        read -r mnt src opts < <(findmnt -no TARGET,SOURCE,OPTIONS -T "$datadir" 2>/dev/null) || true
        if [[ -n "${mnt:-}" ]]; then
            hh_emit_s filesystem.fs_mountpoint "$mnt"; hh_emit_s filesystem.fs_device "$src"
            if [[ ",${opts:-}," == *,ro,* ]]; then echo "filesystem.fs_readonly=true"; else echo "filesystem.fs_readonly=false"; fi
            dev=$(basename "$(readlink -f "$src" 2>/dev/null || echo "$src")")
        fi
        local inodes
        inodes=$(df -i "$datadir" 2>/dev/null | awk 'NR==2 && $2>0 {printf "%.2f %d", $3/$2*100, $4}')
        [[ -n "$inodes" ]] && { hh_emit filesystem.inodes_used_pct "${inodes% *}"; hh_emit filesystem.inodes_free "${inodes#* }"; }
        if [[ -n "${dev:-}" ]]; then
            local ds ios rms wms iot; ds=$(awk -v d="$dev" '$3==d{print $4+$8, $7, $11, $13}' "$HH_PROC/diskstats" 2>/dev/null)
            if [[ -n "$ds" ]]; then
                read -r ios rms wms iot <<<"$ds"
                cur+="disk_ios=$ios"$'\n'"disk_ms=$((rms + wms))"$'\n'"disk_iot=$iot"$'\n'
                local p_ios p_ms p_iot p_t
                p_ios=$(hh_prev_get disk_ios); p_ms=$(hh_prev_get disk_ms); p_iot=$(hh_prev_get disk_iot); p_t=$(hh_prev_get t)
                if [[ -n "$p_iot" && -n "$p_t" && "$now" -gt "$p_t" && "$iot" -ge "$p_iot" && "$ios" -ge "$p_ios" ]]; then
                    hh_emit saturation.io_util_pct "$(awk -v a="$iot" -v b="$p_iot" -v dt="$((now - p_t))" 'BEGIN{v=(a-b)/(dt*1000)*100; if(v>100)v=100; printf "%.2f", v}')"
                    hh_emit saturation.io_await_ms "$(awk -v a="$((rms + wms))" -v b="$p_ms" -v n="$((ios - p_ios))" 'BEGIN{printf "%.2f", (n>0)?(a-b)/n:0}')"
                fi
            fi
        fi

        # network (#1182): all non-loopback, non-virtual interfaces combined
        local nd
        nd=$(awk -F'[: ]+' 'NR>2{n=$2; if(n=="lo"||n~/^(veth|docker|br-|virbr|cni|flannel|cali|tun|tap)/)next; rp+=$4;re+=$5;rd+=$6;tp+=$12;te+=$13;td+=$14} END{if(NR>2) print rp,re,rd,tp,te,td}' "$HH_PROC/net/dev" 2>/dev/null)
        if [[ -n "$nd" ]]; then
            cur+="net=$nd"$'\n'
            local pn; pn=$(hh_prev_get net)
            if [[ -n "$pn" ]]; then
                awk -v c="$nd" -v p="$pn" 'BEGIN{split(c,a," ");split(p,b," ");
                    for(i=1;i<=6;i++) if(a[i]<b[i]) exit;
                    drp=a[3]-b[3]+a[6]-b[6]; rxp=a[1]-b[1]; txp=a[4]-b[4]; rxe=a[2]-b[2]; txe=a[5]-b[5];
                    printf "network.net_rx_err_pct=%.2f\n", (rxp+rxe>0)?rxe/(rxp+rxe)*100:0;
                    printf "network.net_tx_err_pct=%.2f\n", (txp+txe>0)?txe/(txp+txe)*100:0;
                    printf "network.net_drop_pct=%.2f\n", (rxp+txp+drp>0)?drp/(rxp+txp+drp)*100:0}'
            fi
        fi
        local tcp; tcp=$(awk '/^Tcp:/{ if(!h){for(i=1;i<=NF;i++){if($i=="RetransSegs")r=i; if($i=="OutSegs")o=i} h=1} else if(r&&o) print $r, $o}' "$HH_PROC/net/snmp" 2>/dev/null)
        if [[ -n "$tcp" ]]; then
            cur+="tcp=$tcp"$'\n'
            local pt; pt=$(hh_prev_get tcp)
            [[ -n "$pt" ]] && hh_emit network.tcp_retrans_pct "$(awk -v c="$tcp" -v p="$pt" 'BEGIN{split(c,a," ");split(p,b," "); if(a[2]>b[2]&&a[1]>=b[1]) printf "%.2f",(a[1]-b[1])/(a[2]-b[2])*100}')"
        fi
        local cc cm
        cc=$(cat "$HH_PROC/sys/net/netfilter/nf_conntrack_count" 2>/dev/null) || cc=""
        cm=$(cat "$HH_PROC/sys/net/netfilter/nf_conntrack_max" 2>/dev/null) || cm=""
        [[ -n "$cc" && -n "$cm" && "$cm" -gt 0 ]] && hh_emit network.conntrack_used_pct "$(awk -v a="$cc" -v m="$cm" 'BEGIN{printf "%.2f", a/m*100}')"
        local fa fm
        fa=$(awk '{print $1}' "$HH_PROC/sys/fs/file-nr" 2>/dev/null) || fa=""
        fm=$(cat "$HH_PROC/sys/fs/file-max" 2>/dev/null) || fm=""
        [[ -n "$fa" && -n "$fm" && "$fm" -gt 0 ]] && hh_emit network.fd_used_pct "$(awk -v a="$fa" -v m="$fm" 'BEGIN{printf "%.2f", a/m*100}')"

        # client process + unit (#1170, #1181)
        local pid; pid=$(pgrep -x XDC 2>/dev/null | head -1) || pid=""
        if [[ -n "$pid" && -r "$HH_PROC/$pid/stat" ]]; then
            hh_emit client_process.pid "$pid"
            local ticks start
            read -r ticks start < <(sed 's/^.*) //' "$HH_PROC/$pid/stat" | awk '{print $12+$13, $20}') || true
            local p_ticks; p_ticks=$(hh_prev_get ticks); p_t=$(hh_prev_get t)
            [[ -n "${ticks:-}" ]] && cur+="ticks=$ticks"$'\n'
            [[ -n "${ticks:-}" && -n "$p_ticks" && -n "$p_t" && "$now" -gt "$p_t" && "$ticks" -ge "$p_ticks" ]] && \
                hh_emit client_process.cpu_pct "$(awk -v a="$ticks" -v b="$p_ticks" -v dt="$((now - p_t))" 'BEGIN{printf "%.2f",(a-b)/100/dt*100}')"
            hh_emit client_process.rss_bytes "$(awk '/^VmRSS:/{print $2*1024}' "$HH_PROC/$pid/status" 2>/dev/null)"
            hh_emit client_process.threads "$(awk '/^Threads:/{print $2}' "$HH_PROC/$pid/status" 2>/dev/null)"
            hh_emit client_process.open_fds "$(ls "$HH_PROC/$pid/fd" 2>/dev/null | wc -l | tr -d ' ')"
            local bt; bt=$(awk '/^btime /{print $2}' "$HH_PROC/stat" 2>/dev/null)
            if [[ -n "$bt" && -n "${start:-}" ]]; then
                hh_emit client_process.start_time "$((bt + start / 100))"
                hh_emit client_process.uptime_sec "$((now - bt - start / 100))"
            fi
            local unit
            unit=$(awk -F: '{n=split($3,s,"/"); if(s[n] ~ /^[A-Za-z0-9:_.@-]+\.service$/) u=s[n]} END{print u}' "$HH_PROC/$pid/cgroup" 2>/dev/null)
            if [[ -n "$unit" ]] && command -v systemctl >/dev/null 2>&1; then
                local show; show=$(timeout 3 systemctl show "$unit" -p ActiveState,SubState,NRestarts,ActiveEnterTimestamp,Result 2>/dev/null) || show=""
                if [[ -n "$show" ]]; then
                    hh_emit_s client_unit.manager systemd; hh_emit_s client_unit.unit "$unit"
                    hh_emit_s client_unit.active_state "$(sed -n 's/^ActiveState=//p' <<<"$show")"
                    hh_emit_s client_unit.sub_state "$(sed -n 's/^SubState=//p' <<<"$show")"
                    hh_emit_s client_unit.result "$(sed -n 's/^Result=//p' <<<"$show")"
                    hh_emit_s client_unit.active_enter_ts "$(sed -n 's/^ActiveEnterTimestamp=//p' <<<"$show")"
                    hh_emit client_unit.n_restarts "$(sed -n 's/^NRestarts=//p' <<<"$show")"
                fi
            fi
        fi

        # hardware (#1184): absent tools or paths => field omitted
        hh_emit hardware.temp_max_c "$(cat "$HH_SYS"/class/hwmon/hwmon*/temp*_input "$HH_SYS"/class/thermal/thermal_zone*/temp 2>/dev/null | awk '$1>-50000 && $1<=150000 && (m==""||$1>m){m=$1} END{if(m!="") printf "%.1f", m/1000}')"
        compgen -G "$HH_SYS/devices/system/edac/mc/mc*/ue_count" >/dev/null && \
            hh_emit hardware.ecc_uncorrectable "$(cat "$HH_SYS"/devices/system/edac/mc/mc*/ue_count 2>/dev/null | awk '{s+=$1} END{print s+0}')"
        [[ -r "$HH_PROC/mdstat" ]] && hh_emit hardware.raid_degraded "$(awk '/blocks/ && match($0,/\[[U_]+\]$/){ if (substr($0,RSTART,RLENGTH) ~ /_/) n++ } END{print n+0}' "$HH_PROC/mdstat")"
        if command -v smartctl >/dev/null 2>&1; then
            local cache="${HH_STATE}.smart" cnow; cnow=$now
            if [[ ! -f "$cache" || $((cnow - $(stat -c %Y "$cache" 2>/dev/null || echo 0))) -ge 600 ]]; then
                : > "$cache" 2>/dev/null || true
                for f in "$HH_SYS"/class/nvme/nvme*; do
                    [[ -e "$f" ]] || continue
                    timeout 2 smartctl -j -a "/dev/$(basename "$f")" 2>/dev/null \
                        | jq -r '.nvme_smart_health_information_log | select(.percentage_used != null) | "\(.percentage_used) \(.critical_warning // 0)"' >> "$cache" 2>/dev/null || true
                done
            fi
            local sm; sm=$(sort -rn "$cache" 2>/dev/null | head -1)
            [[ -n "$sm" ]] && { hh_emit hardware.nvme_percentage_used "${sm% *}"; hh_emit hardware.nvme_critical_warning "${sm#* }"; }
        fi
    } 2>/dev/null > "${HH_STATE}.out.$$" || true

    # persist counters for the next heartbeat's deltas, then assemble JSON
    printf '%st=%s\n' "$cur" "$now" > "$HH_STATE" 2>/dev/null || true
    jq -Rn 'reduce inputs as $l ({};
        ($l | capture("^(?<k>[^=]+)=(?<v>.*)$")?) as $c
        | if $c == null then . else
          setpath($c.k | split("."); $c.v | if startswith("@") then .[1:]
              elif . == "true" then true elif . == "false" then false
              else (tonumber? // .) end) end)' < "${HH_STATE}.out.$$" 2>/dev/null || echo '{}'
    rm -f "${HH_STATE}.out.$$" 2>/dev/null || true
    return 0
}

#==============================================================================
# Collect Metrics
#==============================================================================
collect_metrics() {
    # Block height
    local block_hex
    block_hex=$(rpc_call "eth_blockNumber" | jq -r '.result // "0x0"')
    local block_height
    block_height=$(hex_to_dec "$block_hex")

    # Genesis hash verification
    local genesis_hash=""
    local genesis_network=""
    local genesis_mismatch=false
    local genesis_resp
    genesis_resp=$(rpc_call "eth_getBlockByNumber" '["0x0", false]')
    genesis_hash=$(echo "$genesis_resp" | jq -r '.result.hash // ""' 2>/dev/null || echo "")
    
    # Known genesis hashes
    local MAINNET_GENESIS="0x4a9d748bd78a8d0385b67788c2435dcdb914f98a96250b68863a1f8b7642d6b1"
    local APOTHEM_GENESIS="0xbdea512b4f12ff1135ec92c00dc047ffb93890c2ea1aa0eefe9b013d80640075"
    
    if [[ "$genesis_hash" == "$MAINNET_GENESIS" ]]; then
        genesis_network="mainnet"
    elif [[ "$genesis_hash" == "$APOTHEM_GENESIS" ]]; then
        genesis_network="apothem"
    elif [[ -n "$genesis_hash" ]]; then
        genesis_network="unknown"
    fi

    # Detect chain id from RPC (decimal) for dynamic network support
    local chain_id_hex chain_id
    chain_id_hex=$(rpc_call "eth_chainId" | jq -r '.result // "0x0"')
    chain_id=$(hex_to_dec "$chain_id_hex" 2>/dev/null || echo "0")
    [[ -z "$chain_id" || "$chain_id" == "0" ]] && chain_id=""
    
    # Check for mismatch with configured NETWORK env var
    local expected_network="${NETWORK:-}"
    if [[ -n "$expected_network" && -n "$genesis_network" && "$genesis_network" != "unknown" ]]; then
        if [[ "$expected_network" != "$genesis_network" ]]; then
            genesis_mismatch=true
            warn "⚠️ GENESIS MISMATCH: configured NETWORK=$expected_network but genesis hash matches $genesis_network ($genesis_hash)"
        else
            log "✅ Genesis verified: $genesis_network ($genesis_hash)"
        fi
    fi
    
    # Sync status
    local sync_resp
    sync_resp=$(rpc_call "eth_syncing")
    local is_syncing=false
    local sync_progress=""
    if [[ "$(echo "$sync_resp" | jq -r '.result')" != "false" ]]; then
        is_syncing=true
        local current_block highest_block
        current_block=$(hex_to_dec "$(echo "$sync_resp" | jq -r '.result.currentBlock // "0x0"')")
        highest_block=$(hex_to_dec "$(echo "$sync_resp" | jq -r '.result.highestBlock // "0x0"')")
        if [[ "$highest_block" -gt 0 ]]; then
            sync_progress=$(awk "BEGIN {printf \"%.2f\", ($current_block / $highest_block) * 100}")
        fi
    fi
    
    # Peers
    local peers_resp
    peers_resp=$(rpc_call "admin_peers")
    local peer_count
    peer_count=$(echo "$peers_resp" | jq -r '.result | length // 0' 2>/dev/null || echo "0")
    
    # Auto-inject peers if count is 0
    if [[ "$peer_count" -eq 0 ]]; then
        log "⚠️ No peers connected — auto-injecting from SkyNet..."
        inject_peers "$RPC_URL" && {
            # Re-fetch peer count after injection
            peers_resp=$(rpc_call "admin_peers")
            peer_count=$(echo "$peers_resp" | jq -r '.result | length // 0' 2>/dev/null || echo "0")
            log "📊 Peer count after injection: $peer_count"
        } || warn "Auto-injection failed"
    fi
    
    # Build peers array
    local peers_json="[]"
    if [[ "$peer_count" -gt 0 ]]; then
        peers_json=$(echo "$peers_resp" | jq '[.result[]? | {
            enode: .enode,
            name: .name,
            remoteAddress: .network.remoteAddress,
            protocols: (.protocols | keys),
            direction: (if .network.inbound then "inbound" else "outbound" end)
        }]' 2>/dev/null || echo "[]")
    fi
    
    # TX Pool
    local txpool_resp
    txpool_resp=$(rpc_call "txpool_status")
    local tx_pending tx_queued
    tx_pending=$(hex_to_dec "$(echo "$txpool_resp" | jq -r '.result.pending // "0x0"')" 2>/dev/null || echo "0")
    tx_queued=$(hex_to_dec "$(echo "$txpool_resp" | jq -r '.result.queued // "0x0"')" 2>/dev/null || echo "0")
    
    # Gas price
    local gas_resp
    gas_resp=$(rpc_call "eth_gasPrice")
    local gas_price
    gas_price=$(echo "$gas_resp" | jq -r '.result // "0x0"')
    
    # Coinbase
    local coinbase
    coinbase=$(rpc_call "eth_coinbase" | jq -r '.result // "0x0"')
    
    # Client version
    local node_info
    node_info=$(rpc_call "admin_nodeInfo")
    local client_version
    client_version=$(echo "$node_info" | jq -r '.result.name // "Unknown"')
    
    # Update enode if not set (single-run mode)
    if [[ -z "$DETECT_ENODE" ]]; then
        DETECT_ENODE=$(echo "$node_info" | jq -r '.result.enode // ""')
    fi
    
    # Detect client type from version string
    local client_type="unknown"
    if echo "$client_version" | grep -qi "XDC\|XDPoS"; then
        client_type="XDC"
    elif echo "$client_version" | grep -qi "erigon"; then
        client_type="erigon"
    elif echo "$client_version" | grep -qi "geth\|go-ethereum"; then
        client_type="geth"
    fi
    
    # Get public IPv4 with timeout and fallback
    local ipv4=""
    ipv4=$(curl -s -4 --max-time 2 https://ifconfig.me 2>/dev/null || curl -s -4 --max-time 2 https://api.ipify.org 2>/dev/null || echo "")
    
    # Get public IPv6 with timeout and fallback
    local ipv6=""
    ipv6=$(curl -s -6 --max-time 2 https://ifconfig6.me 2>/dev/null || curl -s -6 --max-time 2 https://api6.ipify.org 2>/dev/null || echo "")
    
    # Replace container IP in enode with public IP
    if [[ -n "$DETECT_ENODE" && -n "$ipv4" ]]; then
        local enode_port="${DETECT_ENODE##*:}"
        local enode_prefix="${DETECT_ENODE%%@*}"
        DETECT_ENODE="${enode_prefix}@${ipv4}:${enode_port}"
    fi
    
    # Get OS information
    local os_type os_release os_arch kernel
    os_type=$(uname -s)
    os_release=$(cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | cut -d'"' -f2 || echo "Unknown")
    os_arch=$(uname -m)
    kernel=$(uname -r)
    
    # Masternode check with detailed node type detection
    local is_masternode=false
    local node_type="fullnode"
    if [[ "$coinbase" != "0x0" && "$coinbase" != "0x0000000000000000000000000000000000000000" && "$coinbase" != "null" ]]; then
        # Check if coinbase is a candidate using XDCValidator contract
        # XDCValidator proxy: 0x0000000000000000000000000000000000000088
        local is_candidate=false
        local candidate_check
        # Encode isCandidate(address) call: 0x2d5b6ebf + padded address
        local encoded_addr="${coinbase:2}"
        while [[ ${#encoded_addr} -lt 64 ]]; do
            encoded_addr="0${encoded_addr}"
        done
        local call_data="0x2d5b6ebf${encoded_addr}"
        
        candidate_check=$(rpc_call "eth_call" "[{\"to\":\"0x0000000000000000000000000000000000000088\",\"data\":\"${call_data}\"},\"latest\"]")
        if [[ "$(echo "$candidate_check" | jq -r '.result // "0x0"')" == "0x0000000000000000000000000000000000000000000000000000000000000001" ]]; then
            is_candidate=true
        fi
        
        # Check if in active masternode set
        local mn_check
        mn_check=$(rpc_call "XDPoS_getMasternodesByNumber" '["latest"]')
        local in_active_set=false
        if echo "$mn_check" | jq -r '.result[]?' 2>/dev/null | grep -qi "${coinbase#0x}"; then
            is_masternode=true
            in_active_set=true
        fi
        
        # Determine node type
        if [[ "$is_candidate" == "true" ]]; then
            if [[ "$in_active_set" == "true" ]]; then
                node_type="masternode"
            else
                node_type="standby"
            fi
        else
            node_type="fullnode"
        fi
    fi
    
    # System resources
    local cpu_percent mem_percent disk_percent disk_used disk_total
    cpu_percent=$(awk '/^cpu /{u=$2+$4; t=$2+$3+$4+$5+$6+$7+$8; printf "%.0f", u/t*100}' /proc/stat 2>/dev/null || echo "0")
    mem_percent=$(free 2>/dev/null | awk '/Mem:/ {printf "%.1f", $3/$2*100}' || echo "0")
    disk_percent=$(df -h / 2>/dev/null | awk 'NR==2 {gsub(/%/,""); print $5}' || echo "0")
    disk_used=$(df -BG / 2>/dev/null | awk 'NR==2 {gsub(/G/,""); print $3}' || echo "0")
    disk_total=$(df -BG / 2>/dev/null | awk 'NR==2 {gsub(/G/,""); print $2}' || echo "0")
    
    # RPC latency
    local rpc_start rpc_end rpc_latency
    rpc_start=$(date +%s%N)
    rpc_call "eth_blockNumber" >/dev/null
    rpc_end=$(date +%s%N)
    rpc_latency=$(( (rpc_end - rpc_start) / 1000000 ))
    
    # Security scan
    local security_json
    security_json=$(detect_security)
    
    # Build heartbeat payload safely with jq (no raw string interpolation)
    jq -n \
        --arg nodeId "$NODE_ID" \
        --argjson chainId "${chain_id:-null}" \
        --arg network "$genesis_network" \
        --argjson blockHeight "$(json_num "$block_height")" \
        --argjson syncing "$is_syncing" \
        --argjson syncProgress "$( [[ -n "$sync_progress" ]] && json_num "$sync_progress" || echo null)" \
        --argjson peerCount "$(json_num "$peer_count")" \
        --argjson peers "${peers_json:-[]}" \
        --argjson txPending "$(json_num "$tx_pending")" \
        --argjson txQueued "$(json_num "$tx_queued")" \
        --arg gasPrice "$gas_price" \
        --arg coinbase "$coinbase" \
        --arg clientVersion "$client_version" \
        --arg clientType "$client_type" \
        --argjson isMasternode "$is_masternode" \
        --arg nodeType "$node_type" \
        --arg ipv4 "$ipv4" \
        --arg ipv6 "$ipv6" \
        --arg osType "$os_type" \
        --arg osRelease "$os_release" \
        --arg osArch "$os_arch" \
        --arg osKernel "$kernel" \
        --argjson cpuPercent "$(json_num "$cpu_percent")" \
        --argjson memPercent "$(json_num "$mem_percent")" \
        --argjson diskPercent "$(json_num "$disk_percent")" \
        --argjson diskUsedGb "$(json_num "$disk_used")" \
        --argjson diskTotalGb "$(json_num "$disk_total")" \
        --argjson security "${security_json:-"{}"}" \
        --argjson rpcLatencyMs "$(json_num "$rpc_latency")" \
        --arg enode "$DETECT_ENODE" \
        --arg stateScheme "$(detect_state_scheme)" \
        --arg dockerImage "${DOCKER_IMAGE:-}" \
        --arg startupParams "$(detect_startup_params)" \
        --arg genesisHash "$genesis_hash" \
        --arg genesisNetwork "$genesis_network" \
        --argjson genesisMismatch "$genesis_mismatch" \
        --arg timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --arg sentAt "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" \
        --argjson hostHealth "$(collect_host_health 2>/dev/null || echo '{}')" \
        '{
            nodeId: $nodeId,
            chainId: $chainId,
            network: $network,
            blockHeight: $blockHeight,
            syncing: $syncing,
            syncProgress: $syncProgress,
            peerCount: $peerCount,
            peers: $peers,
            txPool: {pending: $txPending, queued: $txQueued},
            gasPrice: $gasPrice,
            coinbase: $coinbase,
            clientVersion: $clientVersion,
            clientType: $clientType,
            isMasternode: $isMasternode,
            nodeType: $nodeType,
            ipv4: $ipv4,
            ipv6: $ipv6,
            os: {type: $osType, release: $osRelease, arch: $osArch, kernel: $osKernel},
            system: {
                cpuPercent: $cpuPercent,
                memoryPercent: $memPercent,
                diskPercent: $diskPercent,
                diskUsedGb: $diskUsedGb,
                diskTotalGb: $diskTotalGb
            },
            security: $security,
            rpcLatencyMs: $rpcLatencyMs,
            enode: $enode,
            stateScheme: $stateScheme,
            dockerImage: $dockerImage,
            startupParams: $startupParams,
            genesis: {hash: $genesisHash, network: $genesisNetwork, mismatch: $genesisMismatch},
            timestamp: $timestamp,
            sent_at: $sentAt
            ,hostHealth: $hostHealth
        } | if .syncProgress == null then del(.syncProgress) else . end
          | if (.hostHealth | length) == 0 then del(.hostHealth) else . end'
}

#==============================================================================
# Detect State Scheme (PBSS=path, HBSS=hash)
#==============================================================================
detect_state_scheme() {
    local scheme="hash"  # default HBSS
    # Check container args for --state.scheme path
    if [[ -n "${XDC_CONTAINER_NAME:-}" ]]; then
        local args
        args=$(docker inspect "$XDC_CONTAINER_NAME" --format '{{join .Config.Cmd " "}}' 2>/dev/null || true)
        if echo "$args" | grep -q "state.scheme.*path\|state\.scheme=path"; then
            scheme="path"
        elif echo "$args" | grep -q "state.scheme.*hash\|state\.scheme=hash"; then
            scheme="hash"
        fi
        # Also check if container logs mention path scheme
        if [[ "$scheme" == "hash" ]]; then
            local log_scheme
            log_scheme=$(docker logs "$XDC_CONTAINER_NAME" 2>&1 | grep -oE "scheme=(path|hash)" | tail -1 | cut -d= -f2)
            [[ -n "$log_scheme" ]] && scheme="$log_scheme"
        fi
    fi
    echo "$scheme"
}

#==============================================================================
# Detect Docker Image
#==============================================================================
detect_startup_params() {
    if [[ -n "${XDC_CONTAINER_NAME:-}" ]]; then
        docker inspect "$XDC_CONTAINER_NAME" --format '{{join .Config.Cmd " "}}' 2>/dev/null | head -c 500 || true
    fi
}

#==============================================================================
# Write Heartbeat Status File
#==============================================================================
write_heartbeat_status() {
    local status="$1"
    local error="${2:-}"
    
    # Write status to shared file for dashboard
    jq -n \
        --arg lastHeartbeat "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        --arg status "$status" \
        --arg skynetUrl "$SKYNET_API" \
        --arg nodeId "$NODE_ID" \
        --arg nodeName "$NODE_NAME" \
        --arg error "$error" \
        '{lastHeartbeat: $lastHeartbeat, status: $status, skynetUrl: $skynetUrl,
          nodeId: $nodeId, nodeName: $nodeName, error: $error}' \
        > /tmp/skynet-heartbeat.json
}

#==============================================================================
# Push Heartbeat
#==============================================================================
push_heartbeat() {
    # $1: "retried" — internal guard so the re-register-and-retry path runs at
    # most once (fixes unbounded recursion on repeated NOT_FOUND failures).
    local retried="${1:-}"
    local payload
    payload=$(collect_metrics)
    
    local response
    response=$(api_call POST "/nodes/heartbeat" "$payload")
    
    if echo "$response" | jq -e '.success // .data.ok // .ok' >/dev/null 2>&1; then
        write_heartbeat_status "success" ""
        local commands
        commands=$(echo "$response" | jq -r '.commands[]?' 2>/dev/null)
        if [[ -n "$commands" ]]; then
            log "📋 Received commands: $commands"
            execute_commands "$commands"
        fi
        return 0
    else
        local error_msg
        error_msg=$(echo "$response" | jq -r '.error // "Unknown error"')
        err "Heartbeat failed: $error_msg"
        write_heartbeat_status "failed" "$error_msg"
        
        # If node not found, re-register and retry exactly once (bounded)
        if [[ "$error_msg" == *"not found"* || "$error_msg" == *"NOT_FOUND"* ]] && [[ "$retried" != "retried" ]]; then
            warn "Node not found, re-registering..."
            if register_node; then
                push_heartbeat "retried"
                return $?
            fi
        fi
        return 1
    fi
}

#==============================================================================
# Execute Remote Commands
#==============================================================================
execute_commands() {
    local commands="$1"
    while IFS= read -r cmd; do
        case "$cmd" in
            restart)
                log "🔄 Executing restart..."
                if docker ps --format '{{.Names}}' 2>/dev/null | grep -qi xdc; then
                    docker restart "$(docker ps --format '{{.Names}}' | grep -i xdc | head -1)" &
                else
                    systemctl restart xdc-node 2>/dev/null || true
                fi
                ;;
            update)
                # Remote auto-update disabled (issue #450): executing a
                # server-supplied, unsigned script as root is a remote code
                # execution vector. Log the request; updates must be applied
                # manually after verifying the release signature.
                warn "⬆️ Update command received — remote auto-update is disabled."
                warn "   Apply updates manually after verifying the release signature."
                ;;
        esac
    done <<< "$commands"
}

#==============================================================================
# Peer Injection
#==============================================================================
inject_peers() {
    local rpc_url="${1:-$RPC_URL}"
    local added=0
    
    # Fetch healthy peers from SkyNet API
    local peers_resp
    peers_resp=$(curl -s -f "${SKYNET_API}/${SKYNET_API_VERSION}/peers/healthy?limit=20" 2>/dev/null || echo "")
    
    if [[ -z "$peers_resp" ]]; then
        warn "Could not fetch peers from SkyNet API"
        return 1
    fi
    
    # Parse and add each peer
    local enodes
    enodes=$(echo "$peers_resp" | jq -r '.peers[]?.enode // empty' 2>/dev/null)
    
    if [[ -z "$enodes" ]]; then
        warn "No peers returned from SkyNet API"
        return 1
    fi
    
    while IFS= read -r enode; do
        [[ -z "$enode" ]] && continue
        
        local result
        result=$(curl -s -X POST "$rpc_url" \
            -H "Content-Type: application/json" \
            -d "$(jq -nc --arg enode "$enode" \
                '{"jsonrpc":"2.0","method":"admin_addPeer","params":[$enode],"id":1}')" \
            2>/dev/null | jq -r '.result // false')
        
        if [[ "$result" == "true" ]]; then
            ((added++)) || true
        fi
    done <<< "$enodes"
    
    log "✅ Added $added peers from SkyNet"
    return 0
}

#==============================================================================
# Command Queue Processing
#==============================================================================
process_commands() {
    local commands="${1:-}"
    [[ -z "$commands" ]] && return 0
    
    while IFS='|' read -r cmd arg; do
        case "$cmd" in
            restart)
                log "🔄 Restart command received"
                ;;
            update)
                log "⬆️ Update command received (version: $arg)"
                ;;
            add_peers)
                log "🔗 Adding peers from SkyNet..."
                inject_peers || warn "Peer injection failed"
                ;;
            *)
                warn "Unknown command: $cmd"
                ;;
        esac
    done <<< "$commands"
}

#==============================================================================
# Daemon Mode
#==============================================================================
run_daemon() {
    log "🚀 Starting XDC SkyNet agent daemon (interval: ${HEARTBEAT_INTERVAL}s)"
    
    # Ensure registered
    load_state
    if [[ -z "$NODE_ID" ]]; then
        register_node || { err "Failed to register. Exiting."; exit 1; }
    fi
    
    while true; do
        push_heartbeat && log "💓 Heartbeat sent (node=$NODE_ID)" || warn "Heartbeat failed"
        sleep "$HEARTBEAT_INTERVAL"
    done
}

#==============================================================================
# Install as Service
#==============================================================================
install_service() {
    log "📦 Installing XDC SkyNet agent..."
    
    # Create config and state directories
    mkdir -p /etc/xdc-node "${XDC_STATE_DIR}"
    
    # Create config if not exists
    if [[ ! -f "$CONF_FILE" ]]; then
        cat > "$CONF_FILE" <<EOF
# XDC SkyNet Agent Configuration
SKYNET_API_URL=${SKYNET_API}
SKYNET_API_KEY=${SKYNET_API_KEY}
XDC_RPC_URL=${RPC_URL}
NODE_NAME=${NODE_NAME}
NODE_ROLE=${NODE_ROLE}
HEARTBEAT_INTERVAL=30
EOF
        chmod 600 "$CONF_FILE"
        log "Created config at $CONF_FILE"
    fi
    
    # Create systemd service
    cat > /etc/systemd/system/xdc-skynet-agent.service <<EOF
[Unit]
Description=XDC SkyNet Monitoring Agent
After=network.target docker.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${SCRIPT_DIR}/agent.sh --daemon
Restart=always
RestartSec=10
EnvironmentFile=-/etc/xdc-node/skynet.conf

[Install]
WantedBy=multi-user.target
EOF
    
    systemctl daemon-reload
    systemctl enable xdc-skynet-agent
    systemctl start xdc-skynet-agent
    
    log "✅ Agent installed and started as systemd service"
    log "   Config: $CONF_FILE"
    log "   State:  $STATE_FILE"
    log "   Service: systemctl status xdc-skynet-agent"
}

#==============================================================================
# Main
#==============================================================================
main() {
    local action="${1:-heartbeat}"
    
    case "$action" in
        --register|-r)
            load_state
            register_node
            ;;
        --daemon|-d)
            run_daemon
            ;;
        --install|-i)
            load_state
            if [[ -z "$NODE_ID" ]]; then
                register_node || { err "Registration failed"; exit 1; }
            fi
            install_service
            ;;
        --status|-s)
            load_state
            if [[ -n "$NODE_ID" ]]; then
                echo "Node ID:  $NODE_ID"
                echo "API URL:  $SKYNET_API"
                echo "RPC URL:  $RPC_URL"
                echo "State:    $STATE_FILE"
                api_call GET "/nodes/${NODE_ID}/status" | jq .
            else
                echo "Not registered. Run: $0 --register"
            fi
            ;;
        --add-peers|-p)
            log "🔗 Adding peers from SkyNet API..."
            inject_peers "$RPC_URL" || { err "Failed to add peers"; exit 1; }
            ;;
        --heartbeat|heartbeat|"")
            load_state
            if [[ -z "$NODE_ID" ]]; then
                log "Not registered yet, auto-registering..."
                register_node || { 
                    err "Registration failed"
                    write_heartbeat_status "registration_failed" "Failed to register node"
                    exit 1
                }
            fi
            if push_heartbeat; then
                log "✅ Heartbeat sent"
            else
                err "Heartbeat failed"
            fi
            ;;
        --help|-h)
            echo "XDC SkyNet Agent — Monitor your XDC node"
            echo ""
            echo "Usage: $0 [option]"
            echo ""
            echo "Options:"
            echo "  (none)       Send a heartbeat (auto-registers if needed)"
            echo "  --register   Force re-registration with XDC SkyNet"
            echo "  --daemon     Run as daemon (heartbeat every ${HEARTBEAT_INTERVAL}s)"
            echo "  --install    Install as systemd service"
            echo "  --status     Show registration status"
            echo "  --add-peers  Fetch and add peers from SkyNet API"
            echo "  --help       Show this help"
            echo ""
            echo "Config: $CONF_FILE"
            echo "API:    $SKYNET_API"
            ;;
        *)
            err "Unknown option: $action"
            echo "Run '$0 --help' for usage"
            exit 1
            ;;
    esac
}

# Only run main when executed directly (allows tests to source this file)
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    main "$@"
fi
