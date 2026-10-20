-- Migration 261 (up): hard-fork countdown alert dedupe (#1158).
-- One row per (chain, upgrade, offset hours): that threshold already fired.
CREATE TABLE IF NOT EXISTS skynet.upgrade_alert_sent (
  chain_id     integer     NOT NULL,
  upgrade_id   text        NOT NULL,           -- '<activation block>:<fork name>'
  offset_hours integer     NOT NULL,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, upgrade_id, offset_hours)
);
