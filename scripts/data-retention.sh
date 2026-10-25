#!/bin/bash
#===============================================================================
# XDC SkyNet - Data Retention Policy Implementation
#===============================================================================
# Implements automated data retention for time-series metrics tables
# to prevent unbounded database growth.
#
# Issue #681: the script is lifecycle-aware. Raw node_metrics are deleted only
# after their 1-hour rollup exists in skynet.node_metrics_hourly (migration
# 194), and warm rollups are deleted only after a cold_tier_exports manifest
# entry proves they were archived to the S3 cold tier — nothing is blindly
# deleted (RETENTION_REQUIRE_ROLLUP=true, the default).
#
# Usage: ./scripts/data-retention.sh [apply|dry-run|status]
#===============================================================================

set -euo pipefail

# Configuration
# node_metrics retention matches skynet.cleanup_old_metrics() (migration 018):
# a single 90-day policy (#456 — the script previously deleted after 7 days
# while migrations 018/021 said 90).
RETENTION_DAYS_METRICS="${RETENTION_DAYS_METRICS:-90}"
RETENTION_DAYS_RAW="${RETENTION_DAYS_RAW:-7}"
RETENTION_DAYS_AGGREGATED="${RETENTION_DAYS_AGGREGATED:-90}"
RETENTION_DAYS_INCIDENTS="${RETENTION_DAYS_INCIDENTS:-365}"
RETENTION_DAYS_CHAIN="${RETENTION_DAYS_CHAIN:-14}"
BATCH_SIZE="${BATCH_SIZE:-10000}"
DRY_RUN="${DRY_RUN:-false}"
# Issue #681: lifecycle guard. When true (default) raw node_metrics are only
# deleted once their hour bucket exists in skynet.node_metrics_hourly
# (migration 198), and warm rollups are only deleted once covered by a
# cold_tier_exports manifest entry — the script never deletes data that has
# not been rolled up / archived. Set to 'false' to restore the old
# delete-only behavior.
RETENTION_REQUIRE_ROLLUP="${RETENTION_REQUIRE_ROLLUP:-true}"

# Database connection
# Preferred source: DATABASE_URL (what dashboard/.env actually sets). The DB_*
# fallbacks below only apply when DATABASE_URL is absent — previously the
# fallbacks (localhost:5443/xdc_gateway) pointed at a dead database and the
# cron job silently "succeeded" deleting 0 rows (#524).
DB_HOST="${DB_HOST:-}"
DB_PORT="${DB_PORT:-}"
DB_NAME="${DB_NAME:-}"
DB_USER="${DB_USER:-}"
DB_SCHEMA="${DB_SCHEMA:-skynet}"
# Issue #694: dead-man's-switch heartbeat. Point this at the monitor's push
# URL (POST /api/v1/heartbeat/:token) so a silently broken retention cron
# raises an alert. Leave empty to disable.
SKYNET_HEARTBEAT_URL="${SKYNET_HEARTBEAT_URL:-}"

if [[ -z "$DB_HOST" && -n "${DATABASE_URL:-}" ]]; then
    # Parse postgresql://user:pass@host:port/dbname?query (password must not
    # contain a raw '@'; URL-encoded credentials are not decoded).
    _url="${DATABASE_URL#*://}"
    _creds=""; _rest="$_url"
    if [[ "$_url" == *@* ]]; then
        _creds="${_url%%@*}"
        _rest="${_url##*@}"
    fi
    if [[ -n "$_creds" ]]; then
        DB_USER="${_creds%%:*}"
        [[ "$_creds" == *:* ]] && DB_PASSWORD="${_creds#*:}"
    fi
    _hostport="${_rest%%/*}"
    DB_HOST="${_hostport%%:*}"
    if [[ "$_hostport" == *:* ]]; then DB_PORT="${_hostport##*:}"; fi
    DB_NAME="${_rest#*/}"
    DB_NAME="${DB_NAME%%\?*}"
fi

DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-skynet}"
DB_USER="${DB_USER:-skynet}"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

#===============================================================================
# Helper Functions
#===============================================================================

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"
}

log_info() {
    log "${GREEN}INFO${NC}: $*"
}

log_warn() {
    log "${YELLOW}WARN${NC}: $*"
}

log_error() {
    log "${RED}ERROR${NC}: $*" >&2
}

# Issue #694: ping the SkyNet heartbeat monitor after a successful apply.
# Best-effort — a heartbeat failure must never fail the retention run itself.
ping_heartbeat() {
    if [[ -n "$SKYNET_HEARTBEAT_URL" ]]; then
        curl -fsS -m 10 -X POST "$SKYNET_HEARTBEAT_URL" > /dev/null 2>&1 \
            || log_warn "Heartbeat ping failed ($SKYNET_HEARTBEAT_URL)"
    fi
}

# Execute SQL query
query() {
    local sql="$1"
    PGPASSWORD="${DB_PASSWORD:-}" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -t -c "$sql" 2>/dev/null
}

# Execute SQL with dry-run check
execute_sql() {
    local sql="$1"
    local description="$2"
    
    if [[ "$DRY_RUN" == "true" ]]; then
        log_warn "[DRY-RUN] Would execute: $description"
        echo "  SQL: $sql"
        return 0
    fi
    
    log_info "Executing: $description"
    query "$sql"
}

#===============================================================================
# Retention Functions
#===============================================================================

get_table_count() {
    local table="$1"
    local condition="${2:-}"
    
    local sql="SELECT COUNT(*) FROM ${DB_SCHEMA}.${table}"
    [[ -n "$condition" ]] && sql="$sql WHERE $condition"
    
    query "$sql" | xargs
}

get_table_size() {
    local table="$1"
    
    query "SELECT pg_size_pretty(pg_total_relation_size('${DB_SCHEMA}.${table}'))" | xargs
}

table_exists() {
    local table="$1"
    [[ "$(query "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = '${DB_SCHEMA}' AND table_name = '${table}')" | xargs)" == "t" ]]
}

# Clean old node_metrics
retain_node_metrics() {
    log_info "Processing node_metrics retention..."

    # Issue #681 lifecycle guard: raw samples must be rolled up to
    # skynet.node_metrics_hourly (migration 198) before they may be deleted,
    # otherwise multi-year trend history is silently lost.
    local rollup_guard=""
    if [[ "$RETENTION_REQUIRE_ROLLUP" == "true" ]]; then
        if ! table_exists "node_metrics_hourly"; then
            log_warn "skynet.node_metrics_hourly missing (migration 198 not applied) — skipping node_metrics deletion so un-rolled-up data is not lost. Set RETENTION_REQUIRE_ROLLUP=false to override."
            return 0
        fi
        rollup_guard="AND EXISTS (
                            SELECT 1 FROM ${DB_SCHEMA}.node_metrics_hourly h
                            WHERE h.node_id = nm.node_id
                              AND h.bucket = date_trunc('hour', nm.collected_at)
                        )"
    fi
    
    local count_before
    count_before=$(get_table_count "node_metrics")
    log_info "Current node_metrics rows: $count_before"
    log_info "Current node_metrics size: $(get_table_size "node_metrics")"
    
    # Delete in batches to avoid long locks
    local deleted=0
    local batch_deleted=1
    
    while [[ "$batch_deleted" -gt 0 ]]; do
        if [[ "$DRY_RUN" == "false" ]]; then
            batch_deleted=$(query "
                WITH deleted AS (
                    DELETE FROM ${DB_SCHEMA}.node_metrics
                    WHERE id IN (
                        SELECT id FROM ${DB_SCHEMA}.node_metrics nm
                        WHERE nm.collected_at < NOW() - INTERVAL '${RETENTION_DAYS_METRICS} days'
                        ${rollup_guard}
                        ORDER BY nm.collected_at
                        LIMIT ${BATCH_SIZE}
                    )
                    RETURNING id
                )
                SELECT COUNT(*) FROM deleted;
            " | xargs)
            deleted=$((deleted + batch_deleted))
            log_info "  Deleted batch: $batch_deleted rows"
        else
            batch_deleted=0
        fi
    done
    
    if [[ "$DRY_RUN" == "true" ]]; then
        local would_delete
        would_delete=$(query "
            SELECT COUNT(*) FROM ${DB_SCHEMA}.node_metrics nm
            WHERE nm.collected_at < NOW() - INTERVAL '${RETENTION_DAYS_METRICS} days'
            ${rollup_guard}
        " | xargs)
        log_warn "[DRY-RUN] Would delete $would_delete rows older than $RETENTION_DAYS_METRICS days"
    else
        log_info "Total deleted: $deleted rows"
        log_info "Remaining node_metrics rows: $(get_table_count "node_metrics")"
    fi
}

# Issue #681: prune warm-tier rollups (skynet.node_metrics_hourly) — but only
# ranges that the cold-tier manifest (skynet.cold_tier_exports) proves have
# been exported to S3. Never deletes un-archived rollups.
retain_metric_rollups() {
    log_info "Processing node_metrics_hourly (warm tier) retention..."

    if ! table_exists "node_metrics_hourly"; then
        log_warn "node_metrics_hourly table does not exist, skipping"
        return 0
    fi

    local count_before
    count_before=$(get_table_count "node_metrics_hourly")
    log_info "Current node_metrics_hourly rows: $count_before"

    if [[ "$RETENTION_REQUIRE_ROLLUP" == "true" ]]; then
        if ! table_exists "cold_tier_exports"; then
            log_warn "skynet.cold_tier_exports missing (migration 198 not applied) — skipping warm-rollup deletion so un-archived data is not lost. Set RETENTION_REQUIRE_ROLLUP=false to override."
            return 0
        fi
        execute_sql "
            DELETE FROM ${DB_SCHEMA}.node_metrics_hourly h
            WHERE h.bucket < NOW() - INTERVAL '${RETENTION_DAYS_AGGREGATED} days'
              AND EXISTS (
                  SELECT 1 FROM ${DB_SCHEMA}.cold_tier_exports e
                  WHERE h.bucket >= e.range_start AND h.bucket < e.range_end
              )
        " "Delete warm rollups older than $RETENTION_DAYS_AGGREGATED days that are exported to the cold tier"
    else
        execute_sql "
            DELETE FROM ${DB_SCHEMA}.node_metrics_hourly
            WHERE bucket < NOW() - INTERVAL '${RETENTION_DAYS_AGGREGATED} days'
        " "Delete warm rollups older than $RETENTION_DAYS_AGGREGATED days"
    fi

    if [[ "$DRY_RUN" == "false" ]]; then
        log_info "Remaining node_metrics_hourly rows: $(get_table_count "node_metrics_hourly")"
    fi
}

# Clean old peer_snapshots
retain_peer_snapshots() {
    log_info "Processing peer_snapshots retention..."
    
    local count_before
    count_before=$(get_table_count "peer_snapshots")
    log_info "Current peer_snapshots rows: $count_before"
    
    execute_sql "
        DELETE FROM ${DB_SCHEMA}.peer_snapshots
        WHERE collected_at < NOW() - INTERVAL '${RETENTION_DAYS_RAW} days'
    " "Delete peer_snapshots older than $RETENTION_DAYS_RAW days"
    
    if [[ "$DRY_RUN" == "false" ]]; then
        log_info "Remaining peer_snapshots rows: $(get_table_count "peer_snapshots")"
    fi
}

# Clean old incidents (keep longer)
retain_incidents() {
    log_info "Processing incidents retention..."
    
    local count_before
    count_before=$(get_table_count "incidents")
    log_info "Current incidents rows: $count_before"
    
    execute_sql "
        DELETE FROM ${DB_SCHEMA}.incidents
        WHERE detected_at < NOW() - INTERVAL '${RETENTION_DAYS_INCIDENTS} days'
        AND status != 'active'
    " "Delete resolved incidents older than $RETENTION_DAYS_INCIDENTS days"
    
    if [[ "$DRY_RUN" == "false" ]]; then
        log_info "Remaining incidents rows: $(get_table_count "incidents")"
    fi
}

# Clean old audit logs
retain_audit_logs() {
    log_info "Processing audit_logs retention..."
    
    local table_exists
    table_exists=$(query "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = '${DB_SCHEMA}' AND table_name = 'audit_log')" | xargs)
    
    if [[ "$table_exists" != "t" ]]; then
        log_warn "audit_log table does not exist, skipping"
        return 0
    fi
    
    execute_sql "
        DELETE FROM ${DB_SCHEMA}.audit_log
        WHERE created_at < NOW() - INTERVAL '${RETENTION_DAYS_INCIDENTS} days'
    " "Delete audit logs older than $RETENTION_DAYS_INCIDENTS days"
}

# Clean old stats_blocks (grows ~271k rows/day, nothing else prunes it)
retain_stats_blocks() {
    log_info "Processing stats_blocks retention..."

    local table_exists
    table_exists=$(query "SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = '${DB_SCHEMA}' AND table_name = 'stats_blocks')" | xargs)

    if [[ "$table_exists" != "t" ]]; then
        log_warn "stats_blocks table does not exist, skipping"
        return 0
    fi

    local count_before
    count_before=$(get_table_count "stats_blocks")
    log_info "Current stats_blocks rows: $count_before"

    execute_sql "
        DELETE FROM ${DB_SCHEMA}.stats_blocks
        WHERE first_seen_at < NOW() - INTERVAL '${RETENTION_DAYS_RAW} days'
    " "Delete stats_blocks older than $RETENTION_DAYS_RAW days"

    if [[ "$DRY_RUN" == "false" ]]; then
        log_info "Remaining stats_blocks rows: $(get_table_count "stats_blocks")"
    fi
}

retain_block_propagation() {
    log_info "Processing block_propagation retention..."

    if ! table_exists "block_propagation"; then
        log_warn "block_propagation table does not exist, skipping"
        return 0
    fi

    # Readers look back at most 24 h (node baselines, last 500 blocks); the
    # table had no retention and grew to 30M rows. Batched on the received_at
    # index so the first run does not hold one long delete.
    if [[ "$DRY_RUN" == "true" ]]; then
        log_warn "[DRY-RUN] Would delete block_propagation rows older than $RETENTION_DAYS_RAW days: $(query "SELECT COUNT(*) FROM ${DB_SCHEMA}.block_propagation WHERE received_at < NOW() - INTERVAL '${RETENTION_DAYS_RAW} days'" | xargs)"
        return 0
    fi

    local deleted=0
    local batch_deleted=1
    while [[ "$batch_deleted" -gt 0 ]]; do
        batch_deleted=$(query "
            WITH deleted AS (
                DELETE FROM ${DB_SCHEMA}.block_propagation
                WHERE id IN (
                    SELECT id FROM ${DB_SCHEMA}.block_propagation
                    WHERE received_at < NOW() - INTERVAL '${RETENTION_DAYS_RAW} days'
                    LIMIT ${BATCH_SIZE}
                )
                RETURNING id
            )
            SELECT COUNT(*) FROM deleted;
        " | xargs)
        batch_deleted=${batch_deleted:-0}
        deleted=$((deleted + batch_deleted))
    done
    log_info "Deleted $deleted block_propagation rows older than $RETENTION_DAYS_RAW days"
}

retain_chain_history() {
    log_info "Processing chain_transactions / chain_logs / chain_blocks retention..."

    if ! table_exists "chain_blocks" || ! table_exists "chain_transactions"; then
        log_warn "chain index tables do not exist, skipping"
        return 0
    fi

    # The chain indexer stores every mainnet/apothem transaction; the dashboard
    # only reads recent ones (stats block page, search). Neither table has a
    # time index, so cut per chain by block number: the newest indexed block
    # older than the window, from chain_blocks timestamps. chain_blocks goes
    # last; the indexer's reorg check only needs its cursor block, which is
    # always recent.
    local chain cutoff t col
    for chain in $(query "SELECT DISTINCT chain_id FROM ${DB_SCHEMA}.chain_blocks" | xargs); do
        cutoff=$(query "SELECT COALESCE(MAX(number), 0) FROM ${DB_SCHEMA}.chain_blocks WHERE chain_id = ${chain} AND timestamp < NOW() - INTERVAL '${RETENTION_DAYS_CHAIN} days'" | xargs)
        [[ -z "$cutoff" || "$cutoff" == "0" ]] && continue
        for t in chain_transactions chain_logs chain_blocks; do
            table_exists "$t" || continue
            col=block_number; [[ "$t" == "chain_blocks" ]] && col=number
            if [[ "$DRY_RUN" == "true" ]]; then
                log_warn "[DRY-RUN] Would delete $t rows of chain $chain at or below block $cutoff: $(query "SELECT COUNT(*) FROM ${DB_SCHEMA}.$t WHERE chain_id = ${chain} AND ${col} <= ${cutoff}" | xargs)"
                continue
            fi
            local deleted=0 batch_deleted=1
            while [[ "$batch_deleted" -gt 0 ]]; do
                batch_deleted=$(query "
                    WITH deleted AS (
                        DELETE FROM ${DB_SCHEMA}.$t
                        WHERE ctid = ANY(ARRAY(
                            SELECT ctid FROM ${DB_SCHEMA}.$t
                            WHERE chain_id = ${chain} AND ${col} <= ${cutoff}
                            LIMIT ${BATCH_SIZE}
                        ))
                        RETURNING 1
                    )
                    SELECT COUNT(*) FROM deleted;
                " | xargs)
                batch_deleted=${batch_deleted:-0}
                deleted=$((deleted + batch_deleted))
            done
            log_info "Deleted $deleted $t rows of chain $chain at or below block $cutoff (older than $RETENTION_DAYS_CHAIN days)"
        done
    done
}

# Vacuum and analyze tables after cleanup
optimize_tables() {
    if [[ "$DRY_RUN" == "true" ]]; then
        log_warn "[DRY-RUN] Would VACUUM ANALYZE tables"
        return 0
    fi
    
    log_info "Running VACUUM ANALYZE on affected tables..."
    
    PGPASSWORD="${DB_PASSWORD:-}" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -c "
        VACUUM ANALYZE ${DB_SCHEMA}.node_metrics;
        VACUUM ANALYZE ${DB_SCHEMA}.peer_snapshots;
        VACUUM ANALYZE ${DB_SCHEMA}.incidents;
        VACUUM ANALYZE ${DB_SCHEMA}.stats_blocks;
        VACUUM ANALYZE ${DB_SCHEMA}.block_propagation;
        VACUUM ANALYZE ${DB_SCHEMA}.chain_transactions;
        VACUUM ANALYZE ${DB_SCHEMA}.chain_logs;
        VACUUM ANALYZE ${DB_SCHEMA}.chain_blocks;
    " 2>/dev/null || log_warn "VACUUM may require higher privileges"
}

#===============================================================================
# Status Reporting
#===============================================================================

show_status() {
    log_info "=== Data Retention Status ==="
    log_info "Retention Configuration:"
    log_info "  Node metrics: $RETENTION_DAYS_METRICS days"
    log_info "  Raw data (peers/stats_blocks): $RETENTION_DAYS_RAW days"
    log_info "  Aggregated metrics (warm rollups): $RETENTION_DAYS_AGGREGATED days"
    log_info "  Incidents: $RETENTION_DAYS_INCIDENTS days"
    log_info "  Lifecycle guard (#681): $RETENTION_REQUIRE_ROLLUP"
    echo
    
    log_info "Table Status:"
    
    local tables=("node_metrics" "peer_snapshots" "incidents" "stats_blocks")
    for table in "${tables[@]}"; do
        local count
        local size
        count=$(get_table_count "$table")
        size=$(get_table_size "$table")
        log_info "  $table: $count rows, $size"
    done

    # Issue #681: warm/cold tier status (only once migration 198 is applied)
    if table_exists "node_metrics_hourly"; then
        log_info "  node_metrics_hourly (warm): $(get_table_count "node_metrics_hourly") rows, $(get_table_size "node_metrics_hourly")"
        local unrolled
        unrolled=$(query "
            SELECT COUNT(*) FROM ${DB_SCHEMA}.node_metrics nm
            WHERE nm.collected_at < NOW() - INTERVAL '${RETENTION_DAYS_METRICS} days'
              AND NOT EXISTS (
                  SELECT 1 FROM ${DB_SCHEMA}.node_metrics_hourly h
                  WHERE h.node_id = nm.node_id
                    AND h.bucket = date_trunc('hour', nm.collected_at)
              )
        " | xargs)
        log_info "  raw rows > ${RETENTION_DAYS_METRICS}d without a rollup (protected by guard): ~$unrolled rows"
    fi
    if table_exists "cold_tier_exports"; then
        local exports
        exports=$(get_table_count "cold_tier_exports")
        log_info "  cold_tier_exports (cold): $exports exported day-objects"
    fi
    
    echo
    log_info "Old Data Estimates:"
    
    local old_metrics
    old_metrics=$(get_table_count "node_metrics" "collected_at < NOW() - INTERVAL '${RETENTION_DAYS_METRICS} days'")
    log_info "  node_metrics > ${RETENTION_DAYS_METRICS} days: ~$old_metrics rows"
    
    local old_peers
    old_peers=$(get_table_count "peer_snapshots" "collected_at < NOW() - INTERVAL '${RETENTION_DAYS_RAW} days'")
    log_info "  peer_snapshots > ${RETENTION_DAYS_RAW} days: ~$old_peers rows"
}

#===============================================================================
# Partition Management (for TimescaleDB)
#===============================================================================

setup_partitioning() {
    log_info "Setting up time-based partitioning..."
    
    # Check if TimescaleDB is available
    local has_timescale
    has_timescale=$(query "SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'timescaledb')" | xargs)
    
    if [[ "$has_timescale" != "t" ]]; then
        log_warn "TimescaleDB not available, using standard PostgreSQL"
        return 0
    fi
    
    log_info "TimescaleDB detected, setting up hypertables..."
    
    # Convert node_metrics to hypertable if not already (schema-qualified —
    # a same-named table in another schema must not satisfy this check, #456)
    local is_hypertable
    is_hypertable=$(query "SELECT EXISTS (SELECT FROM timescaledb_information.hypertables WHERE hypertable_schema = '${DB_SCHEMA}' AND hypertable_name = 'node_metrics')" | xargs)
    
    if [[ "$is_hypertable" != "t" ]]; then
        execute_sql "
            SELECT create_hypertable('${DB_SCHEMA}.node_metrics', 'collected_at', 
                chunk_time_interval => INTERVAL '1 day',
                if_not_exists => TRUE
            );
        " "Convert node_metrics to hypertable"
    else
        log_info "node_metrics is already a hypertable"
    fi
    
    # No TimescaleDB retention policy here — retention is owned by
    # skynet.cleanup_old_metrics() (migration 018, 90 days) so there is a
    # single policy and no 7d/90d conflict (#456).
}

#===============================================================================
# Main
#===============================================================================

show_help() {
    cat <<EOF
XDC SkyNet Data Retention Policy Tool

Usage: $0 [command] [options]

Commands:
    apply       Apply retention policy (delete old data)
    dry-run     Show what would be deleted without deleting
    status      Show current retention status
    setup       Set up TimescaleDB partitioning
    help        Show this help message

Environment Variables:
    DATABASE_URL     postgres connection URL (preferred; parsed for host/port/
                     db/user/password when DB_HOST is not set explicitly)
    DB_HOST          Database host (default: from DATABASE_URL, else localhost)
    DB_PORT          Database port (default: from DATABASE_URL, else 5432)
    DB_NAME          Database name (default: from DATABASE_URL, else skynet)
    DB_USER          Database user (default: from DATABASE_URL, else skynet)
    DB_PASSWORD      Database password
    DB_SCHEMA        Schema name (default: skynet)
    RETENTION_DAYS_METRICS      node_metrics retention in days (default: 90,
                                matches skynet.cleanup_old_metrics() from migration 018)
    RETENTION_DAYS_RAW          Raw data retention in days (default: 7)
    RETENTION_DAYS_AGGREGATED   Warm-rollup (node_metrics_hourly) retention in
                                days (default: 90); only exported ranges are
                                deleted unless RETENTION_REQUIRE_ROLLUP=false
    RETENTION_DAYS_INCIDENTS    Incident retention in days (default: 365)
    RETENTION_REQUIRE_ROLLUP    Lifecycle guard (#681, default: true): delete
                                raw metrics only when their 1h rollup exists,
                                and warm rollups only when exported to the
                                cold tier. 'false' restores delete-only mode.
    BATCH_SIZE       Delete batch size (default: 10000)
    SKYNET_HEARTBEAT_URL  Heartbeat monitor push URL (#694); pinged after a
                     successful 'apply'. Empty disables the ping.

Examples:
    $0 status                    # Show current status
    $0 dry-run                   # Preview what would be deleted
    $0 apply                     # Apply retention policy
    $0 setup                     # Set up TimescaleDB partitioning
EOF
}

case "${1:-}" in
    apply|dry-run|status)
        # Connection preflight (#524): without this, a wrong DB target made
        # query() swallow the error and the script logged "deleted: 0" with
        # exit 0 — an invisible failure. Abort loudly instead.
        if ! PGPASSWORD="${DB_PASSWORD:-}" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -t -A -c "SELECT 1" >/dev/null 2>&1; then
            log_error "Cannot connect to Postgres at ${DB_HOST}:${DB_PORT}/${DB_NAME} as ${DB_USER} — aborting so the failure is visible (cron mail / non-zero exit)."
            exit 1
        fi
        ;;
esac

case "${1:-}" in
    apply)
        DRY_RUN=false
        log_info "Applying data retention policy..."
        retain_node_metrics
        retain_metric_rollups
        retain_peer_snapshots
        retain_incidents
        retain_audit_logs
        retain_stats_blocks
        retain_block_propagation
        retain_chain_history
        optimize_tables
        log_info "Retention policy applied successfully"
        ping_heartbeat
        ;;
    dry-run)
        DRY_RUN=true
        log_info "Running in dry-run mode..."
        retain_node_metrics
        retain_metric_rollups
        retain_peer_snapshots
        retain_incidents
        retain_audit_logs
        retain_stats_blocks
        retain_block_propagation
        retain_chain_history
        ;;
    status)
        show_status
        ;;
    setup)
        setup_partitioning
        ;;
    help|--help|-h)
        show_help
        ;;
    *)
        log_error "Unknown command: ${1:-}"
        show_help
        exit 1
        ;;
esac
