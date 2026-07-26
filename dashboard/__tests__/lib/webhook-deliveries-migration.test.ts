/**
 * Static guard for issue #727 — migration 141 creates the
 * skynet.webhook_deliveries durable queue/log that lib/webhook-queue.ts,
 * the WebhookDeliveryQueue background job, and the
 * /api/v1/alerts/webhooks/* routes rely on, with the sweeper index behind
 * the queue's due-row lookup, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '141_webhook_deliveries.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '141_webhook_deliveries.down.sql'), 'utf-8');

describe('migration 141 — webhook_deliveries durable queue (#727)', () => {
  it('creates skynet.webhook_deliveries', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.webhook_deliveries\b/i
    );
  });

  it('provides every column written by the delivery queue', () => {
    const requiredColumns = [
      'id',
      'channel_id',
      'url',
      'payload',
      'signature',
      'status',
      'attempts',
      'max_attempts',
      'next_attempt_at',
      'last_attempt_at',
      'response_status',
      'response_body',
      'error',
      'duration_ms',
      'created_at',
      'delivered_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts status to pending/delivered/failed', () => {
    expect(upSql).toMatch(
      /CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'\s*,\s*'delivered'\s*,\s*'failed'\s*\)\s*\)/i
    );
  });

  it('stores the payload as TEXT so the HMAC stays valid (jsonb reorders keys)', () => {
    expect(upSql).toMatch(/payload\s+TEXT\s+NOT\s+NULL/i);
  });

  it('never stores the shared secret — only the pre-computed signature', () => {
    // No `secret` column definition (comments may mention the word).
    expect(upSql).not.toMatch(/^\s*secret\s+[A-Z]/im);
    expect(upSql).toMatch(/signature\s+TEXT/i);
  });

  it('indexes due pending rows for the sweeper', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.webhook_deliveries\s*\(\s*next_attempt_at\s*\)[\s\S]*WHERE\s+status\s*=\s*'pending'/i
    );
  });

  it('has a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.webhook_deliveries/i);
  });
});
