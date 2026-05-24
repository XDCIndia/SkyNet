# Runbook — Postgres outage

**Owner:** Incident Response Commander · DevOps + SRE
**Affects:** every authenticated route, WebSocket broadcasts, background jobs
**Severity:** SEV1 (user-facing) or SEV2 (degraded heartbeats only)
**Average MTTR:** target 15 min restore, 60 min full sync

## How you'll know

1. **/api/health returns 503** with body `{db: 'down'}` *(after issue D-02
   lands — pre-D-02, this endpoint can lie; check the DB pulse table
   manually: see step 2)*.
2. **Sentry / Prometheus alerts** fire on:
   - `skynet_http_request_duration_ms{status="500", route="/api/v1/*"}` p99 > 5s
   - `skynet_db_pool_waiting_total` non-zero for > 30s
   - Circuit breaker `'database'` transitions to OPEN in dev log:
     `Circuit breaker 'database' OPENED until …` (`lib/circuit-breaker.ts`)
3. **Heartbeat ingestion drops to zero** in the fleet status panel.
4. **Agent logs at node operators** show repeated 500s on POST to
   `/api/v1/nodes/heartbeat`.

## Triage (first 5 minutes)

```bash
# 1. Is Postgres alive at all?
docker ps --filter "name=skynet-postgres" --format "{{.Names}} {{.Status}}"

# 2. Can we query at all?
docker exec skynet-postgres psql -U skynet -d skynet -c "SELECT NOW();"

# 3. Is the disk full? (most common cause of read-only)
docker exec skynet-postgres df -h /var/lib/postgresql/data

# 4. Is the connection pool saturated?
docker exec skynet-postgres psql -U skynet -d skynet \
  -c "SELECT count(*), state FROM pg_stat_activity WHERE datname='skynet' GROUP BY state;"

# 5. Are there long-running locks?
docker exec skynet-postgres psql -U skynet -d skynet -c "
  SELECT pid, now()-query_start AS age, state, query
  FROM pg_stat_activity
  WHERE state != 'idle' AND now()-query_start > interval '30 seconds'
  ORDER BY age DESC;"
```

## Mitigations by cause

### A. Disk full (read-only mode)

```bash
# Free space immediately — old metrics are the usual culprit.
docker exec skynet-postgres psql -U skynet -d skynet -c "
  DELETE FROM skynet.node_metrics
  WHERE collected_at < NOW() - INTERVAL '7 days';
  VACUUM FULL skynet.node_metrics;"
```

Then check: `docker exec skynet-postgres df -h /var/lib/postgresql/data`.
If still tight, attach more disk OR archive the table.

**Confirm not read-only:**
```sql
SHOW default_transaction_read_only;  -- should be 'off'
```

### B. Connection pool saturation

The dashboard pool max is **20** (`lib/db/resilient-client.ts:32-39`). If
all 20 are held by long-running queries, the next request gets `acquire
timeout`. Triage:

1. Identify the long query from step 5 above. `pg_terminate_backend(pid)` if
   it's hung.
2. Restart the dashboard process to release connections:
   `pm2 restart skynet-dashboard`.
3. **Don't** restart Postgres just to drop connections — it kills every
   client.

### C. Postgres container crash-loop

```bash
docker logs skynet-postgres --tail 200
# Common: corrupted WAL, mismatched volume on container rebuild
```

If WAL corruption: restore from the most recent backup
(`scripts/backup-restore.sh restore <backup_id>`).

### D. Migration deadlock

Symptom: a `npm run db:migrate` invocation hangs. Find the blocker:

```sql
SELECT blocked.pid AS blocked_pid, blocking.pid AS blocking_pid,
       blocked.query AS blocked_query, blocking.query AS blocking_query
FROM pg_stat_activity blocked
JOIN pg_stat_activity blocking
  ON blocking.pid = ANY(pg_blocking_pids(blocked.pid))
WHERE blocked.datname = 'skynet';
```

Cancel the blocker with `pg_cancel_backend(pid)`; do NOT terminate during a
DDL operation unless you have a backup.

## Recovery

1. Restart the dashboard + WS: `pm2 restart skynet-dashboard skynet-ws`.
2. Watch the circuit breaker transition closed (look for the log line:
   `Circuit breaker 'database' transitioned to CLOSED`).
3. Re-run a smoke set:
   ```bash
   for e in /api/v1/network/health /api/v1/fleet/status /api/v1/alerts/active; do
     curl -sS -o /dev/null -w "$e %{http_code}\n" "http://localhost:3005$e"
   done
   ```
4. Heartbeats catch up automatically — agents retry on their own loop
   (`agent/main.go` ticker interval).

## What to file after the incident

- Open a postmortem issue tagged `postmortem`.
- Include: detection time, mitigation, root cause, the 5 whys, action items.
- Link the master tracking issue.

## Known latent risks the runbook can't fix

These are tracked in `docs/04-loophole-register.md` and need code fixes:

- **D-02** — health endpoint can return 200 while writes are broken (pod
  stays in service). Until #TBD lands, you may not be alerted promptly.
- **D-08** — `db-validate.ts` hard-exits the dashboard on DB unreachable
  at boot; no read-only mode. Causes thundering-herd on recovery.
- **C-10** — circuit breaker can trip prematurely on cold start (5 fails ×
  cold-pool latency).

## Test this runbook quarterly

Drop Postgres deliberately in staging and run through this doc. If a step
fails or is wrong, fix the doc, not just the incident.
