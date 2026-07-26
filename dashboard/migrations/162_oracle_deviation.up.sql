-- Migration 162 (up): oracle / price-feed deviation monitoring (Issue #753).
--
-- skynet.price_feed_sources holds the latest probe per (asset, source):
-- every configured price feed (CEX aggregator, DEX TWAP, on-chain oracle)
-- of every watched asset, with the extracted price, reachability, latency,
-- and the last fetch error.
--
-- skynet.price_deviation_history is the per-asset deviation-over-time
-- series behind the dashboard chart: median reference price, worst
-- cross-source deviation, peg drift, and the assessed status per cycle
-- (7-day retention, pruned by the monitor job).

CREATE TABLE IF NOT EXISTS skynet.price_feed_sources (
  asset       TEXT NOT NULL,                -- watched symbol, e.g. 'XDC'
  source      TEXT NOT NULL,                -- feed name, e.g. 'coingecko'
  kind        TEXT NOT NULL DEFAULT 'cex'
              CHECK (kind IN ('cex', 'dex', 'oracle')),
  price       NUMERIC(30,10),
  reachable   BOOLEAN,
  latency_ms  INTEGER,
  fetched_at  TIMESTAMPTZ,
  last_error  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (asset, source)
);

CREATE TABLE IF NOT EXISTS skynet.price_deviation_history (
  id                BIGSERIAL PRIMARY KEY,
  asset             TEXT NOT NULL,
  reference_price   NUMERIC(30,10),         -- median of healthy sources
  max_deviation_pct NUMERIC(10,4),          -- worst source vs reference, %
  depeg_pct         NUMERIC(10,4),          -- reference vs peg target, %
  status            TEXT NOT NULL
                    CHECK (status IN ('ok', 'diverged', 'severely_diverged', 'depegged', 'severely_depegged')),
  checked_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_price_deviation_history_asset_time
  ON skynet.price_deviation_history (asset, checked_at DESC);

COMMENT ON TABLE skynet.price_feed_sources IS 'Latest price per watched asset/source for oracle deviation monitoring (#753)';
COMMENT ON TABLE skynet.price_deviation_history IS 'Deviation/depeg samples per watched asset (#753); 7-day retention';
