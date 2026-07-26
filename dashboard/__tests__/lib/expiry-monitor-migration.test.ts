/**
 * Static guard for issue #725 — migration 139 creates the
 * skynet.expiry_monitors storage the ExpiryMonitor background job
 * (lib/expiry-monitor.ts) and the /api/security/expiry route rely on, with
 * the unique index behind the API's ON CONFLICT clause, plus a paired
 * rollback and idempotent seeds for the official XDC endpoints.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '139_ssl_domain_expiry.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '139_ssl_domain_expiry.down.sql'), 'utf-8');

describe('migration 139 — expiry_monitors table (#725)', () => {
  it('creates skynet.expiry_monitors', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.expiry_monitors\b/i
    );
  });

  it('provides every column written by the expiry monitor job', () => {
    const requiredColumns = [
      'id',
      'kind',
      'target',
      'port',
      'label',
      'chain_id',
      'is_active',
      'expires_at',
      'issuer',
      'subject',
      'last_checked_at',
      'last_error',
      'consecutive_failures',
      'created_at',
      'updated_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts kind to tls/domain', () => {
    expect(upSql).toMatch(/CHECK\s*\(\s*kind\s+IN\s*\(\s*'tls'\s*,\s*'domain'\s*\)\s*\)/i);
  });

  it('adds a case-insensitive UNIQUE(kind, target, port) index for the API ON CONFLICT clause', () => {
    expect(upSql).toMatch(
      /CREATE\s+UNIQUE\s+INDEX[\s\S]*ON\s+skynet\.expiry_monitors\s*\(\s*kind\s*,\s*lower\(target\)\s*,\s*port\s*\)/i
    );
  });

  it('seeds the official XDC endpoints idempotently', () => {
    for (const target of ['rpc.xdc.org', 'rpc.apothem.network', 'xdc.org', 'xdcscan.com']) {
      expect(upSql, `missing seed for ${target}`).toContain(target);
    }
    expect(upSql).toMatch(/ON\s+CONFLICT\s+DO\s+NOTHING/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.expiry_monitors/i);
  });
});
