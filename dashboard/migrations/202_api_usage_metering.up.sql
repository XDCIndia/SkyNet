-- Issue #670: API per-key usage metering.
--
-- Metered API calls are ingested via POST /api/v1/developer/usage (reported
-- by the API gateway, the official SDKs, or any integrating proxy) and
-- persisted here. Attribution is by key label — never the raw API key — so
-- the metering store holds no secrets.
--
-- Aggregates (per-key requests/error-rate/latency, per-endpoint breakdown,
-- monthly quota usage vs API_USAGE_MONTHLY_QUOTA) are computed on read from
-- this table; keys over quota raise a deduped alert in skynet.alerts
-- (fingerprint 'api-usage-quota').

CREATE TABLE IF NOT EXISTS skynet.api_usage_events (
  id          BIGSERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  key_label   TEXT NOT NULL,           -- API-key id / developer slug (attribution label, NOT the key)
  endpoint    TEXT NOT NULL,           -- route path, e.g. /api/v1/nodes
  method      TEXT NOT NULL,           -- HTTP method (GET, POST, …)
  status_code INTEGER NOT NULL,        -- HTTP response status
  ok          BOOLEAN NOT NULL DEFAULT TRUE,
  latency_ms  INTEGER                  -- nullable: rejected/failed calls may have no meaningful latency
);

COMMENT ON TABLE skynet.api_usage_events IS 'Issue #670: per-key API usage metering events with key-label attribution';

-- Window scans (GET aggregates).
CREATE INDEX IF NOT EXISTS idx_api_usage_events_ts
  ON skynet.api_usage_events (ts DESC);

-- Per-key attribution + monthly quota lookups.
CREATE INDEX IF NOT EXISTS idx_api_usage_events_key_ts
  ON skynet.api_usage_events (key_label, ts DESC);
