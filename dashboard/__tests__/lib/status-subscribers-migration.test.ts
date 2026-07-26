/**
 * Static guard for issue #642 — migration 156 creates the
 * skynet.status_subscribers table that lib/status-subscribers.ts and the
 * /api/v1/status/{subscribe,verify,unsubscribe} routes rely on: hashed
 * verification/unsubscribe tokens, pending/active/unsubscribed lifecycle,
 * verification expiry, dead-endpoint failure counting, plus a paired
 * rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '156_status_subscribers.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '156_status_subscribers.down.sql'), 'utf-8');

describe('migration 156 — status_subscribers (#642)', () => {
  it('creates skynet.status_subscribers', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.status_subscribers\b/i
    );
  });

  it('provides every column the subscriber flow writes', () => {
    const requiredColumns = [
      'id',
      'channel',
      'target',
      'status',
      'verification_token_hash',
      'unsubscribe_token_hash',
      'verified_at',
      'unsubscribed_at',
      'expires_at',
      'failure_count',
      'last_notified_at',
      'created_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts channel to webhook/telegram (the alert delivery layer channels)', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*channel\s+IN\s*\(\s*'webhook'\s*,\s*'telegram'\s*\)\s*\)/i
    );
  });

  it('restricts status to pending/active/unsubscribed', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'\s*,\s*'active'\s*,\s*'unsubscribed'\s*\)\s*\)/i
    );
  });

  it('stores only token hashes — never the raw verification/unsubscribe tokens', () => {
    expect(upSql).not.toMatch(/^\s*verification_token\s+[A-Z]/im);
    expect(upSql).not.toMatch(/^\s*unsubscribe_token\s+[A-Z]/im);
    expect(upSql).toMatch(/verification_token_hash\s+TEXT\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/unsubscribe_token_hash\s+TEXT\s+NOT\s+NULL/i);
  });

  it('deduplicates on (channel, target) so re-subscribing refreshes one row', () => {
    expect(upSql).toMatch(/UNIQUE\s*\(\s*channel\s*,\s*target\s*\)/i);
  });

  it('indexes active subscribers for the notification fan-out', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.status_subscribers\s*\(\s*status\s*\)[\s\S]*WHERE\s+status\s*=\s*'active'/i
    );
  });

  it('indexes stale pending rows for the expiry sweep', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.status_subscribers\s*\(\s*expires_at\s*\)[\s\S]*WHERE\s+status\s*=\s*'pending'/i
    );
  });

  it('has a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.status_subscribers/i);
  });
});
