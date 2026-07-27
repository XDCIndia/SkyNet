# Blast Broadcasts — Foundation → Operator Alerts (#499)

The "blast" channel lets the XDC foundation push a network-wide notice —
"upgrade to XDC v2.6.8 before epoch N, CVE-2026-xxxx" — to **every
registered operator via their configured alert channels** (Telegram and
webhook today), with per-node delivery tracking so compliance is measurable.

This complements the banner half of #499 (migration 118,
`POST /api/v1/broadcasts`, `components/BroadcastBanner.tsx`), which renders
the same notice on every dashboard page.

## Data model (migration 209)

- `skynet.broadcasts.sent_at` — when the fan-out last ran (`NULL` = banner
  only, never dispatched).
- `skynet.broadcast_deliveries` — one row per (broadcast, registered node,
  channel type): `status` ∈ `pending | sent | failed | acked`, `attempts`,
  `last_error`, `updated_at`. The `UNIQUE (broadcast_id, node_id,
  channel_type)` constraint makes fan-out idempotent.

## API

All endpoints require an admin API key (`Authorization: Bearer …`).

| Endpoint | Purpose |
| --- | --- |
| `POST /api/v2/admin/broadcasts` | Create + dispatch a blast. |
| `GET /api/v2/admin/broadcasts` | List broadcasts with per-status delivery counts. |
| `GET /api/v2/admin/broadcasts/audience` | Dry-run reach: "will reach N nodes on M channels". |
| `GET /api/v2/admin/broadcasts/:id/deliveries` | Per-node `sent/failed/acked` with attempts and last error. |
| `POST /api/v2/admin/broadcasts/:id/resend` | Re-attempt all failed deliveries immediately. |

### Signing

When `BLAST_SIGNING_SECRET` is set, `POST /api/v2/admin/broadcasts` must
carry an HMAC-SHA256 signature over the **raw request body**:

```
X-SkyNet-Blast-Signature: sha256=<hex hmac>
```

```bash
BODY='{"title":"Upgrade to XDC v2.6.8","body":"Mandatory patch before epoch N","severity":"critical"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$BLAST_SIGNING_SECRET" -hex | awk '{print $2}')"
curl -X POST https://skynet.example.com/api/v2/admin/broadcasts \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -H "X-SkyNet-Blast-Signature: $SIG" \
  -d "$BODY"
```

Unsigned requests are rejected with 401 while the secret is configured.
When `BLAST_SIGNING_SECRET` is unset (dev), the admin key alone gates
blasts and a warning is logged. Every dispatch and resend is written to the
audit log (`broadcast.dispatch` / `broadcast.resend`).

## Delivery semantics

- **Fan-out**: active rows in `skynet.nodes` × active `telegram`/`webhook`
  rows in `skynet.alert_channels`. Other channel types join as their
  drivers land.
- **Silences**: operators can opt out of non-critical blasts with an alert
  silence matching `type="broadcast"` (#496). Silenced rows stay `pending`.
  **Critical blasts are delivered regardless of silences.**
- **Retry**: failed rows are retried by the `BroadcastDeliveryRetry`
  background job (60 s sweep, `ENABLE_BROADCAST_RETRY=false` to disable)
  with exponential backoff — 30 s, 60 s, 120 s … capped at 30 min — until
  5 attempts, then left `failed` for manual resend.
- **Live surface**: each dispatch is also emitted on the WS alert feed
  (`alert:new`, `nodeId: "network"`) and shown by the dashboard banner.

## Admin UI

`/alerts/broadcasts` (Sidebar → Respond → Broadcasts): compose form with
dry-run audience count, plus the delivery dashboard with per-node status
and a **Resend failed** button. The UI uses the sessionStorage admin token
like the alerts page; when `BLAST_SIGNING_SECRET` is enforced, dispatch
from the UI is rejected and signed API calls (above) must be used instead.

## Tests

- `__tests__/lib/blast.test.ts` — signature sign/verify, backoff policy,
  silence bypass, fan-out and delivery tracking, retry sweep.
- `__tests__/api/v2-admin-broadcasts.test.ts` — auth/signature rejection,
  audit logging, happy path.
- `__tests__/lib/blast-migration.test.ts` — migration 209 schema guard.
