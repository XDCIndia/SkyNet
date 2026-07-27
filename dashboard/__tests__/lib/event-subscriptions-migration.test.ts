/**
 * Static guard for issue #755 — migration 174 creates the
 * skynet.event_subscriptions table backing lib/event-subscriptions.ts and the
 * /api/v1/events/subscriptions/* routes, with the active-subscription index
 * behind the publisher lookup, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '174_event_subscriptions.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '174_event_subscriptions.down.sql'), 'utf-8');

describe('migration 174 — event_subscriptions (#755)', () => {
  it('creates skynet.event_subscriptions', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.event_subscriptions\b/i
    );
  });

  it('provides every column used by the subscription manager', () => {
    const requiredColumns = [
      'id',
      'name',
      'url',
      'secret',
      'event_types',
      'filters',
      'is_active',
      'created_at',
      'updated_at',
      'last_matched_at',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('stores event type patterns as a text array and filters as jsonb', () => {
    expect(upSql).toMatch(/event_types\s+TEXT\[\]\s+NOT\s+NULL/i);
    expect(upSql).toMatch(/filters\s+JSONB\s+NOT\s+NULL\s+DEFAULT\s+'\{\}'::jsonb/i);
  });

  it('indexes active subscriptions for the publisher lookup', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX[\s\S]*ON\s+skynet\.event_subscriptions\s*\(\s*is_active\s*\)[\s\S]*WHERE\s+is_active/i
    );
  });

  it('has a paired rollback that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.event_subscriptions/i);
  });
});
