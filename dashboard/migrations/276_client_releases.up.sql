-- 276: latest upstream release per tracked XDC client (#1150). notified_tag
-- dedupes the operator alert: one notification per release.
CREATE TABLE IF NOT EXISTS skynet.client_releases (
  client       TEXT PRIMARY KEY,
  repo         TEXT NOT NULL,
  latest_tag   TEXT NOT NULL,
  published_at TIMESTAMPTZ,
  prerelease   BOOLEAN NOT NULL DEFAULT FALSE,
  etag         TEXT,
  notified_tag TEXT,
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
