-- Migration 211 (up): SkyNet Marketplace listings (#436).
--
-- One row per marketplace listing. A listing is a plugin (extends the
-- dashboard/agent), an integration (connects SkyNet to an external system),
-- or a service (hosted/managed offering). Community submissions land as
-- 'pending' and only become publicly visible once an operator flips them to
-- 'published'; the curated catalog in lib/marketplace.ts ships as 'official'
-- rows that are upserted on read when the table is empty.

CREATE TABLE IF NOT EXISTS skynet.marketplace_listings (
  id BIGSERIAL PRIMARY KEY,
  slug VARCHAR(80) NOT NULL,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(20) NOT NULL
    CHECK (category IN ('plugin', 'integration', 'service')),
  tagline VARCHAR(200) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  author VARCHAR(120) NOT NULL,
  homepage_url TEXT,
  version VARCHAR(40),
  tags TEXT[] NOT NULL DEFAULT '{}',
  installs INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'published', 'suspended')),
  is_official BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT marketplace_listings_slug_unique UNIQUE (slug)
);

-- Marketplace browse page: published listings by category, newest first.
CREATE INDEX IF NOT EXISTS idx_marketplace_listings_category
  ON skynet.marketplace_listings (status, category, created_at DESC);

-- Slug must be a lowercase URL-safe token: used in /api/v1/marketplace/<slug>.
ALTER TABLE skynet.marketplace_listings
  DROP CONSTRAINT IF EXISTS marketplace_listings_slug_format;
ALTER TABLE skynet.marketplace_listings
  ADD CONSTRAINT marketplace_listings_slug_format
  CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,79}$');
