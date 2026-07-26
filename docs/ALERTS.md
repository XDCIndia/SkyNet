# XDCNetOwn (SkyNet) - Alert Configuration

## Overview

This document describes the alerting system in XDCNetOwn (SkyNet), including alert types, severity levels, routing rules, and configuration options.

## Architecture (Issue #498)

SkyNet has **one canonical alert engine**: `dashboard/lib/alert-engine.ts`.
The legacy parallel pipelines (`lib/alert-trigger-engine.ts`,
`services/alert-trigger.ts`, `lib/alerting.ts`) were removed in #498.

```
skynet.alert_rules ──► lib/alert-engine.ts ──► skynet.alerts ──► delivery stage
 (one rule schema)      (evaluate + dedup)      (one row/firing)   ├─ WS broadcast (lib/websocket)
                                                                   └─ lib/alert-delivery (Telegram/webhook)
```

- **Rules** live only in `skynet.alert_rules` (per-rule `threshold_value`,
  `cooldown_minutes`), editable via `/api/v1/alerts/rules`. When the table is
  empty the engine synthesizes bootstrap-only rules from env vars
  (`ALERT_SYNC_STALL_MINUTES`, `ALERT_PEER_DROP_THRESHOLD`,
  `ALERT_OFFLINE_MINUTES`, `ALERT_COOLDOWN_MINUTES`) to preserve legacy
  behavior until seed rows exist (migration `038_alert_engine_consolidation`).
- **Evaluation** computes one fingerprint per `(rule_id, condition_type, node)`
  and inserts into `skynet.alerts` exactly once per firing (see
  [Alert Deduplication](#alert-deduplication)).
- **Delivery** is a separate stage — no delivery logic inside the evaluator.
  Every firing is broadcast over WebSocket and passed to
  `lib/alert-delivery.ts`, which fans out to active `skynet.alert_channels`
  rows, falling back to `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`/`WEBHOOK_URL`
  env vars when no channels are configured.
- **Entry points**: the background scheduler (`services/background-jobs.ts`,
  `ALERT_CHECK_INTERVAL`, default 30s) and the authenticated
  `POST /api/v1/alerts/evaluate` endpoint both call the same `runAlertEngine()`.

## Alert Types

### Node Health Alerts

| Alert Type | Description | Default Severity |
|------------|-------------|------------------|
| `node_offline` | Node not reporting heartbeats | Critical |
| `sync_stall` | Block sync stopped progressing | High |
| `peer_drop` | Peer count dropped significantly | High |
| `disk_critical` | Disk usage exceeded threshold | Critical |
| `memory_high` | Memory usage exceeded threshold | Warning |
| `cpu_high` | CPU usage exceeded threshold | Warning |
| `rpc_error` | RPC endpoint not responding | High |

### XDPoS 2.0 Consensus Alerts

| Alert Type | Description | Default Severity |
|------------|-------------|------------------|
| `qc_timeout` | QC formation taking too long | Warning |
| `timeout_spike` | Multiple consecutive timeouts | Critical |
| `masternode_offline` | Masternode not participating | High |
| `epoch_stall` | Epoch transition failed | Critical |
| `fork_detected` | Blockchain fork detected | Critical |
| `vote_participation_low` | Vote participation below threshold | Warning |

### Security Alerts

| Alert Type | Description | Default Severity |
|------------|-------------|------------------|
| `unauthorized_access` | Unauthorized API access attempt | High |
| `privilege_escalation` | Privilege escalation detected | Critical |
| `suspicious_activity` | Anomalous behavior detected | Warning |
| `bad_block` | Invalid block detected | Critical |

## Severity Levels

### Critical (🔴)

- Immediate action required
- PagerDuty/OpsGenie notification
- Phone call for on-call engineer
- Auto-escalation if not acknowledged in 5 minutes

### High (🟠)

- Action required within 1 hour
- Slack/Discord notification
- Email to operations team
- GitHub issue auto-created

### Warning (🟡)

- Monitor situation
- Dashboard notification
- Email digest
- Logged for trend analysis

### Info (🔵)

- Informational only
- Dashboard log
- No notification

## Alert Configuration

### Global Configuration

```yaml
# alerts.yaml
global:
  # Default notification channels
  channels:
    - slack
    - email
  
  # Rate limiting
  rateLimit:
    maxAlertsPerHour: 100
    groupBy: [nodeId, alertType]
    groupWait: 30s
    groupInterval: 5m
    repeatInterval: 4h
  
  # Inhibition rules
  inhibitRules:
    - sourceMatch:
        severity: critical
      targetMatch:
        severity: warning
      equal: [nodeId]
```

### Node-Specific Configuration

```yaml
# Node-specific overrides
nodes:
  - nodeId: "550e8400-e29b-41d4-a716-446655440000"
    name: "xdc-node-01"
    alerts:
      disk_critical:
        threshold: 85  # Override default 90%
        severity: high  # Override default critical
      
      sync_stall:
        threshold: 300  # 5 minutes
        severity: critical
    
    # Custom notification channels
    channels:
      - slack: "#xdc-node-01-alerts"
      - pagerduty: "service-key-123"
```

### Threshold Configuration

```yaml
thresholds:
  disk:
    warning: 70
    critical: 90
  
  memory:
    warning: 80
    critical: 95
  
  cpu:
    warning: 70
    critical: 90
    duration: 5m  # Must exceed for 5 minutes
  
  peers:
    min: 10
    warning: 15
  
  sync:
    stallDuration: 600  # 10 minutes
    maxLag: 100  # blocks
  
  xdpos:
    qcTimeout: 5000  # 5 seconds
    minVoteParticipation: 90  # percentage
    maxTimeoutsPerEpoch: 5
```

## Notification Channels

### Slack

```yaml
channels:
  slack:
    webhookUrl: "https://hooks.slack.com/services/..."
    channel: "#xdc-alerts"
    username: "SkyNet Bot"
    icon: ":warning:"
    
    # Severity routing
    routing:
      critical: "#xdc-critical"
      high: "#xdc-alerts"
      warning: "#xdc-warnings"
```

### PagerDuty

```yaml
channels:
  pagerduty:
    serviceKey: "your-service-key"
    severityMapping:
      critical: critical
      high: error
      warning: warning
```

### Email

```yaml
channels:
  email:
    smtp:
      host: "smtp.example.com"
      port: 587
      username: "alerts@example.com"
      password: "${SMTP_PASSWORD}"
      tls: true
    
    recipients:
      critical: ["oncall@example.com", "manager@example.com"]
      high: ["ops@example.com"]
      warning: ["alerts@example.com"]
```

### Webhook

```yaml
channels:
  webhook:
    url: "https://your-service.com/webhook"
    headers:
      Authorization: "Bearer ${WEBHOOK_TOKEN}"
    
    # Custom payload template
    template: |
      {
        "alert": "{{alert.name}}",
        "node": "{{node.name}}",
        "severity": "{{alert.severity}}",
        "message": "{{alert.message}}",
        "timestamp": "{{alert.timestamp}}"
      }
```

### Discord

```yaml
channels:
  discord:
    webhookUrl: "https://discord.com/api/webhooks/..."
    username: "SkyNet Alerts"
    avatarUrl: "https://..."
```

## Alert Routing

### Implemented: On-Call Channels & Escalation (Issue #497)

The live implementation is table-driven (migration `102_alert_escalations`):

- **Channel types**: `telegram`, `email`, `webhook`, plus `slack` (incoming webhook + Block Kit), `discord` (webhook embeds), `pagerduty` (Events API v2, `dedup_key` = alert fingerprint), and `opsgenie` (v2 alerts API, `alias` = fingerprint). Managed via `GET/POST/PUT/DELETE /api/v1/alerts/channels` and tested with `POST /api/v1/alerts/channels/test`.
- **Severity routing**: each channel has a `min_severity` gate (`info` < `warning` < `critical`); `skynet.alert_escalations.channel_types` further restricts which channel *types* a severity may route to. Defaults: `critical → pagerduty/opsgenie/slack/discord/telegram/webhook`, `warning → slack/discord/telegram/webhook/email`, `info → none`. A `warning` never reaches PagerDuty unless an operator edits the policy.
- **Ack/escalation**: alerts are acknowledged via `PATCH /api/v1/alerts/active` (`action: 'acknowledge'`). The escalation sweep (`lib/alert-escalation.ts`, background job `AlertEscalationEngine`, every 60s) re-notifies active, unacknowledged alerts once `escalate_after_minutes` has passed (default 5 min for criticals), repeating every `repeat_minutes` up to `max_escalations` attempts, tracked via `alerts.escalated_at` / `alerts.escalation_count`.

### Implemented: Durable Webhook Delivery (Issue #727)

Webhook deliveries are no longer a single fire-and-forget POST. `lib/webhook-queue.ts` + migration `141_webhook_deliveries` provide:

- **Retry queue with exponential backoff**: every webhook payload is persisted in `skynet.webhook_deliveries` before the first attempt. Failures stay `pending` and are retried by the `WebhookDeliveryQueue` background job (every 30 s) with `base * 2^(attempt-1)` backoff (±20% jitter, capped) until delivered or `WEBHOOK_MAX_ATTEMPTS` (default 8) is exhausted, at which point the row is marked `failed`. Delivery is at-least-once.
- **HMAC-SHA256 signing**: when a channel has a `secret`, the body is signed at enqueue time and sent as `X-SkyNet-Signature: sha256=<hex>` (plus `X-SkyNet-Delivery: <uuid>`). The secret is never stored in the delivery log. Receivers verify by recomputing the HMAC over the raw request body. The legacy `X-Webhook-Secret` header is still sent by the direct-send fallback for receivers that expect it.
- **Persisted delivery log + dashboard**: `GET /api/v1/alerts/webhooks/deliveries` (auth required) lists status, attempts, backoff schedule, and last response/error; the dashboard shows it under Alerts → Webhook Deliveries.
- **One-click replay**: `POST /api/v1/alerts/webhooks/deliveries/:id/replay` resets a row and re-sends the exact original payload and signature.
- **Test endpoint**: `POST /api/v1/alerts/webhooks/test` sends a signed test payload through the durable path, either for a saved channel (`{ channelId }`) or an ad-hoc SSRF-guarded target (`{ url, secret? }`).

Tuning env vars: `WEBHOOK_MAX_ATTEMPTS`, `WEBHOOK_BASE_BACKOFF_MS`, `WEBHOOK_MAX_BACKOFF_MS`, `WEBHOOK_SWEEP_INTERVAL_MS`, `ENABLE_WEBHOOK_QUEUE`.

The YAML below is the aspirational target configuration model; the sections above describe what is actually implemented.

### Routing Rules

```yaml
routing:
  # Route by severity
  - match:
      severity: critical
    channels: [pagerduty, slack-critical, email-critical]
    continue: false
  
  # Route by alert type
  - match:
      alertType: sync_stall
    channels: [slack-alerts, email-ops]
    continue: true
  
  # Route by node role
  - match:
      nodeRole: masternode
    channels: [slack-masternodes]
    continue: true
  
  # Default route
  - match:
      severity: warning
    channels: [slack-warnings]
```

### Time-Based Routing

```yaml
routing:
  businessHours:
    schedule: "mon-fri 09:00-17:00"
    timezone: "America/New_York"
    channels: [slack, email]
  
  afterHours:
    schedule: "mon-fri 17:00-09:00, sat-sun"
    channels: [pagerduty, slack-critical]
```

## Alert Deduplication

### Canonical implementation (#498, fixes #452)

Each firing is identified by a single fingerprint:

```
fingerprint = "{rule_id}:{condition_type}:{node_id}"
```

`skynet.alerts` enforces **one active alert per fingerprint** via a partial
unique index (`idx_alerts_fingerprint_active ... WHERE status = 'active'`).
The engine skips a firing when an active alert with the same fingerprint
exists or when one fired within the rule's `cooldown_minutes`; when the
condition clears, the active alert is auto-resolved so the fingerprint can
fire again after recovery. Inserts use `ON CONFLICT DO NOTHING`, so
concurrent engine runs cannot create duplicates.

### Legacy reference (pre-#498, kept for context)

```typescript
interface DeduplicationKey {
  nodeId: string;
  alertType: string;
  fingerprint: string;  // Hash of relevant fields
}

function shouldDeduplicate(newAlert: Alert, existingAlerts: Alert[]): boolean {
  const window = 24 * 60 * 60 * 1000;  // 24 hours
  
  return existingAlerts.some(existing =>
    existing.nodeId === newAlert.nodeId &&
    existing.type === newAlert.type &&
    existing.status === 'open' &&
    (Date.now() - existing.lastSeen.getTime()) < window
  );
}
```

### Deduplication Configuration

```yaml
deduplication:
  enabled: true
  window: 24h
  
  # Fields to match for deduplication
  matchFields:
    - nodeId
    - alertType
    - severity
  
  # Fields that can change without breaking deduplication
  ignoreFields:
    - timestamp
    - message
    - value
```

## Flapping Detection & Hysteresis (Issue #668)

A metric hovering around its threshold used to produce a fire/resolve storm.
The canonical engine now implements three guards (migration 149):

### Hysteresis — separate alert/restore thresholds

Rules may set `restore_threshold_value` (via `POST/PUT /api/v1/alerts/rules`,
field `restoreThresholdValue`). Once an alert is firing it only resolves when
the value crosses the **restore** threshold, not the alert threshold:

```yaml
# Example: alert at disk > 90%, resolve only at disk <= 85%
thresholdValue: 90
restoreThresholdValue: 85   # null/omitted = same as thresholdValue (no dead band)
```

While the value sits in the dead band (85–90%) the firing alert stays active.
Hysteresis applies to the sample-based conditions (`node_offline`,
`peer_count`, `disk_usage`, `cpu_usage`, `memory_usage`, `sync_behind`);
set-based conditions resolve as before.

### Minimum time-in-state

`min_breach_minutes` (API field `minBreachMinutes`, default `0`) requires a
fresh breach to hold **continuously** for that long before the alert fires.
Until then the condition is tracked as `pending` in
`skynet.alert_condition_states`; a breach that clears while pending never
pages anyone.

### Flap detection with suppression

The engine counts `firing <-> ok` transitions per fingerprint inside a
sliding window. When the count reaches the configured maximum the condition
is deemed flapping: any active alert is resolved and the condition is
**suppressed until stable** — no new alerts fire until the suppression
window has elapsed (and `min_breach_minutes` has held again).

Deployment-wide tuning via env vars:

| Variable | Default | Meaning |
|----------|---------|---------|
| `ALERT_FLAP_WINDOW_MINUTES` | `30` | Sliding window for counting state transitions |
| `ALERT_FLAP_MAX_TRANSITIONS` | `4` | Transitions inside the window that trigger suppression |
| `ALERT_FLAP_SUPPRESS_MINUTES` | `60` | How long a flapping condition stays quiet |

All three guards degrade gracefully when migration 149 has not been applied:
the engine then behaves exactly as before (fire immediately, resolve
immediately, no flap suppression).

## Composite & Multi-Condition Rules (Issue #640)

Rules with `condition_type: 'composite'` combine the sample-based leaf
conditions (`node_offline`, `peer_count`, `disk_usage`, `cpu_usage`,
`memory_usage`, `sync_behind`) into Boolean monitors (migration 159). The
expression tree is stored in `alert_rules.expression` (JSONB):

```json
{
  "op": "and",
  "conditions": [
    { "type": "cpu_usage", "threshold": 90 },
    {
      "op": "or",
      "conditions": [
        { "type": "disk_usage", "threshold": 85 },
        { "op": "not", "condition": { "type": "sync_behind", "threshold": 100 } }
      ]
    }
  ]
}
```

Grammar: leaves are `{ "type", "threshold" }`; combinators are
`{ "op": "and"|"or", "conditions": [...] }` and
`{ "op": "not", "condition": <expr> }`. Trees are capped at 8 levels / 32
leaves. Set-based conditions (`sync_stall`, `block_divergence`) cannot be
leaves — they stay top-level rule types.

Create one via `POST /api/v1/alerts/rules`:

```json
{
  "name": "Hot node",
  "conditionType": "composite",
  "thresholdValue": 1,
  "severity": "critical",
  "expression": { "op": "and", "conditions": [
    { "type": "cpu_usage", "threshold": 90 },
    { "type": "disk_usage", "threshold": 85 }
  ] }
}
```

### group_by — per-tag multi-alerts

`groupBy` aggregates breaching nodes into **one alert per group** instead of
one alert per node. Supported keys: `tag`, `role`, `location_country`,
`network`, `client_type`. The rule fires a group alert once at least
`thresholdValue` nodes in that group breach the expression; the alert is
fleet-scoped (`node_id` NULL) and fingerprinted by group key
(`rule:composite:group:tag:eu`):

```json
{
  "name": "Regional outage",
  "conditionType": "composite",
  "thresholdValue": 3,
  "groupBy": ["tag"],
  "expression": { "type": "node_offline", "threshold": 5 }
}
```

— fires one alert per tag once 3+ nodes sharing that tag are offline.

### for_duration

`forDurationMinutes` requires the composite breach to hold that long before
firing. It folds into the #668 state machine: the effective minimum
time-in-state is `max(minBreachMinutes, forDurationMinutes)`.

## Self-Monitoring: Dead Man's Switch (Issue #690)

SkyNet's in-process alert engine cannot fire when SkyNet itself is down — a
silent failure of the watcher is worse than no watcher. The dead man's
switch therefore runs **outside** the SkyNet host and probes the public
health beacon (`GET /api/v1/health`, no auth).

Use `scripts/dead-mans-switch.mjs` from an external cron job, a second
machine, or a GitHub Actions schedule:

```bash
# External cron, every 5 minutes
*/5 * * * * \
  SKYNET_HEALTH_URL=https://xdc.openscan.ai/api/v1/health \
  DEAD_MANS_SWITCH_WEBHOOK_URL=https://hooks.slack.com/services/XXX \
  node /opt/skynet/scripts/dead-mans-switch.mjs
```

- SkyNet is considered **dark** when the beacon is unreachable, returns
  HTTP ≥ 500, or reports `status: "down"`.
- When darkness persists for `DEAD_MANS_WINDOW_SECONDS` (default 900s, i.e.
  three 5-minute probe cycles), a single Slack/Discord-compatible
  `{ "text": ... }` alert is POSTed to `DEAD_MANS_SWITCH_WEBHOOK_URL`; a
  recovery notice follows when the beacon comes back. State is tracked in
  `DEAD_MANS_STATE_FILE` across runs, so the alert fires once per outage.
- Without a webhook URL the script only logs and exits non-zero (0 = ok,
  1 = dark within grace window, 2 = alert fired) — pair it with a cron
  mailer or a dead-man service such as healthchecks.io.

The beacon payload (`chain.last_block_ingested`, `chain.lag_seconds`,
per-component up/down) is documented in
[docs/API_REFERENCE.md](API_REFERENCE.md#health-beacon-skynet-self-monitoring).

## Alert Templates

### Message Templates

```yaml
templates:
  default: |
    **{{alert.severity}}**: {{alert.title}}
    
    Node: {{node.name}} ({{node.host}})
    Time: {{alert.timestamp}}
    
    {{alert.description}}
    
    [View Details]({{alert.dashboardUrl}})
  
  slack: |
    {
      "attachments": [{
        "color": "{{alert.color}}",
        "title": "{{alert.title}}",
        "text": "{{alert.description}}",
        "fields": [
          {"title": "Node", "value": "{{node.name}}", "short": true},
          {"title": "Severity", "value": "{{alert.severity}}", "short": true}
        ],
        "footer": "SkyNet",
        "ts": {{alert.unixTimestamp}}
      }]
    }
  
  email: |
    Subject: [{{alert.severity}}] {{alert.title}} - {{node.name}}
    
    Alert Details:
    ==============
    
    Node: {{node.name}} ({{node.host}})
    Severity: {{alert.severity}}
    Type: {{alert.type}}
    Time: {{alert.timestamp}}
    
    Description:
    {{alert.description}}
    
    Diagnostics:
    {{alert.diagnostics}}
    
    ---
    View in Dashboard: {{alert.dashboardUrl}}
```

## Auto-Remediation

### Remediation Actions

```yaml
autoRemediation:
  enabled: true
  
  actions:
    sync_stall:
      - action: restart_node
        delay: 5m
        requireConfirmation: false
        maxExecutionsPerHour: 2
      
    peer_drop:
      - action: refresh_peers
        delay: 2m
        requireConfirmation: false
      
    disk_critical:
      - action: notify_admin
        delay: 0s
        requireConfirmation: true
      - action: clean_logs
        delay: 10m
        requireConfirmation: false
```

### Action Definitions

```typescript
interface RemediationAction {
  name: string;
  description: string;
  execute: (nodeId: string, alert: Alert) => Promise<Result>;
  rollback?: (nodeId: string) => Promise<void>;
}

const actions: Record<string, RemediationAction> = {
  restart_node: {
    name: "Restart Node",
    description: "Restart the XDC node container",
    execute: async (nodeId) => {
      await fetch(`/api/v1/nodes/${nodeId}/restart`, {
        method: 'POST'
      });
    }
  },
  
  refresh_peers: {
    name: "Refresh Peers",
    description: "Clear and rediscover peers",
    execute: async (nodeId) => {
      await fetch(`/api/v1/nodes/${nodeId}/peers/refresh`, {
        method: 'POST'
      });
    }
  }
};
```

## Alert History

### Retention Policy

```yaml
retention:
  critical: 1year
  high: 6months
  warning: 3months
  info: 1month
  
  # Archive to S3 after retention
  archive:
    enabled: true
    bucket: "skynet-alerts-archive"
    prefix: "alerts/"
```

### Alert Analytics

```sql
-- Alert frequency by type
SELECT 
  alert_type,
  severity,
  COUNT(*) as count,
  AVG(resolution_time) as avg_resolution_time
FROM alerts
WHERE created_at > NOW() - INTERVAL '30 days'
GROUP BY alert_type, severity
ORDER BY count DESC;

-- Alert trends
SELECT 
  DATE_TRUNC('day', created_at) as date,
  COUNT(*) as total_alerts,
  COUNT(CASE WHEN severity = 'critical' THEN 1 END) as critical
FROM alerts
WHERE created_at > NOW() - INTERVAL '30 days'
GROUP BY DATE_TRUNC('day', created_at)
ORDER BY date;
```

## Testing Alerts

### Test Alert Endpoint

```bash
# Send test alert
curl -X POST https://xdc.openscan.ai/api/v1/alerts/test \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "sync_stall",
    "severity": "high",
    "nodeId": "550e8400-e29b-41d4-a716-446655440000"
  }'
```

### Alert Simulation

```yaml
# Simulate alerts for testing
simulation:
  enabled: false  # Set to true for testing
  
  scenarios:
    - name: "High CPU Load"
      nodeId: "test-node-1"
      alertType: "cpu_high"
      severity: warning
      duration: 10m
      interval: 30s
    
    - name: "Sync Stall"
      nodeId: "test-node-2"
      alertType: "sync_stall"
      severity: high
      duration: 15m
```

## See Also

- [ARCHITECTURE.md](./ARCHITECTURE.md) - System architecture
- [API.md](./API.md) - API reference
- [DASHBOARD.md](./DASHBOARD.md) - Dashboard features
- [METRICS.md](./METRICS.md) - Metrics collection
