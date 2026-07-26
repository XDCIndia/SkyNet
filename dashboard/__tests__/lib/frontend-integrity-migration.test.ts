/**
 * Static guard for issue #761 — migration 166 creates the
 * skynet.frontend_integrity_monitors watchlist the FrontendIntegrityMonitor
 * background job (lib/frontend-integrity.ts) and the
 * /api/security/frontend-integrity route rely on, with the unique index
 * behind the API's ON CONFLICT clause, per-monitor interval bounds, plus a
 * paired rollback and idempotent seeds for at least 5 ecosystem properties.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '166_frontend_integrity.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '166_frontend_integrity.down.sql'), 'utf-8');

describe('migration 166 — frontend_integrity_monitors table (#761)', () => {
  it('creates skynet.frontend_integrity_monitors', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.frontend_integrity_monitors\b/i
    );
  });

  it('provides every column written by the frontend integrity job', () => {
    const requiredColumns = [
      'id',
      'name',
      'url',
      'check_dns',
      'check_tls',
      'check_content',
      'interval_seconds',
      'is_active',
      'dns_records',
      'tls_fingerprint',
      'content_hash',
      'last_checked_at',
      'last_changed_at',
      'last_error',
      'consecutive_failures',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('bounds the per-monitor check interval (configurable intervals)', () => {
    expect(upSql).toMatch(/interval_seconds\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+3600/i);
    expect(upSql).toMatch(/CHECK\s*\(\s*interval_seconds\s+BETWEEN\s+300\s+AND\s+86400\s*\)/i);
  });

  it('adds a case-insensitive UNIQUE(lower(url)) index for the API ON CONFLICT clause', () => {
    expect(upSql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX[\s\S]*ON\s+skynet\.frontend_integrity_monitors\s*\(\s*lower\(url\)\s*\)/i
    );
  });

  it('seeds at least 5 ecosystem properties idempotently (#761)', () => {
    for (const url of [
      'https://xdc.org',
      'https://www.xinfin.org',
      'https://xdcscan.com',
      'https://xdc.network',
      'https://apothem.network',
      'https://docs.xdc.org',
    ]) {
      expect(upSql, `missing seed for ${url}`).toContain(url);
    }
    expect(upSql).toMatch(/ON\s+CONFLICT\s+DO\s+NOTHING/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.frontend_integrity_monitors/i);
  });
});
