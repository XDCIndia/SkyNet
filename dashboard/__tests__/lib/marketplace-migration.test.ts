/**
 * Static guard for migration 211 — SkyNet Marketplace listings (#436).
 *
 * lib/marketplace.ts relies on skynet.marketplace_listings (category enum
 * plugin/integration/service, status enum pending/published/suspended,
 * unique URL-safe slug), so this test pins the schema shape and the paired
 * rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '211_marketplace.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '211_marketplace.down.sql'), 'utf-8');

describe('migration 211 — marketplace listings (#436)', () => {
  it('creates skynet.marketplace_listings with the category enum', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.marketplace_listings/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*category\s+IN\s*\(\s*'plugin'\s*,\s*'integration'\s*,\s*'service'\s*\)/i);
  });

  it('uses the status enum pending/published/suspended, defaulting to pending', () => {
    expect(upSql).toMatch(/status\s+VARCHAR\(10\)\s+NOT\s+NULL\s+DEFAULT\s+'pending'/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'\s*,\s*'published'\s*,\s*'suspended'\s*\)/i);
  });

  it('enforces a unique, URL-safe slug', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*slug\s*\)/i);
    expect(upSql).toMatch(/marketplace_listings_slug_format/i);
    expect(upSql).toContain('^[a-z0-9][a-z0-9-]{1,79}$');
  });

  it('tracks moderation flags and engagement counters', () => {
    expect(upSql).toMatch(/is_official\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE/i);
    expect(upSql).toMatch(/installs\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0/i);
    expect(upSql).toMatch(/tags\s+TEXT\[\]/i);
  });

  it('indexes the browse-by-category lookup', () => {
    expect(upSql).toMatch(/idx_marketplace_listings_category/i);
    expect(upSql).toMatch(/\(\s*status\s*,\s*category\s*,\s*created_at\s+DESC\s*\)/i);
  });

  it('ships a down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.marketplace_listings/i);
  });
});
