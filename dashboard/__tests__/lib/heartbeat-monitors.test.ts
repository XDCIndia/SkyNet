/**
 * Tests for issue #694 — heartbeat / dead-man's-switch monitors.
 *
 * Covers the pure status logic, token generation/hashing, the DB-backed
 * ping/check flows (with the global @/lib/db mock), and a static guard on
 * migration 137.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mockQuery } from '@/lib/test-utils';
import {
  generateToken,
  hashToken,
  computeStatus,
  recordPing,
  checkHeartbeatMonitors,
  HEARTBEAT_TOKEN_PATTERN,
  DEFAULT_GRACE_SECONDS,
} from '@/lib/heartbeat-monitors';

describe('heartbeat tokens (#694)', () => {
  it('generates 64-char hex tokens matching the endpoint pattern', () => {
    const token = generateToken();
    expect(token).toMatch(HEARTBEAT_TOKEN_PATTERN);
    expect(generateToken()).not.toBe(token);
  });

  it('hashes tokens as SHA-256 hex', () => {
    const hash = hashToken('abc');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hashToken('abc')).toBe(hash);
    expect(hashToken('abd')).not.toBe(hash);
  });
});

describe('computeStatus (#694)', () => {
  const base = {
    enabled: true,
    expectedIntervalSeconds: 3600,
    graceSeconds: 300,
  };
  const now = new Date('2026-01-01T12:00:00Z');

  it('is disabled when the monitor is disabled', () => {
    expect(computeStatus({ ...base, enabled: false, lastPingAt: null }, now).status).toBe('disabled');
  });

  it('is never when no ping has ever arrived', () => {
    const r = computeStatus({ ...base, lastPingAt: null }, now);
    expect(r.status).toBe('never');
    expect(r.secondsSinceLastPing).toBeNull();
  });

  it('is ok within interval + grace', () => {
    const lastPingAt = new Date(now.getTime() - (3600 + 299) * 1000).toISOString();
    expect(computeStatus({ ...base, lastPingAt }, now).status).toBe('ok');
  });

  it('is late once interval + grace is exceeded', () => {
    const lastPingAt = new Date(now.getTime() - (3600 + 301) * 1000).toISOString();
    const r = computeStatus({ ...base, lastPingAt }, now);
    expect(r.status).toBe('late');
    expect(r.secondsSinceLastPing).toBe(3901);
  });

  it('treats a future ping timestamp as ok (clock skew)', () => {
    const lastPingAt = new Date(now.getTime() + 60_000).toISOString();
    const r = computeStatus({ ...base, lastPingAt }, now);
    expect(r.status).toBe('ok');
    expect(r.secondsSinceLastPing).toBe(0);
  });
});

describe('recordPing (#694)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('updates last_ping_at by token hash and resolves the missed alert', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 7, name: 'backup' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const result = await recordPing(generateToken());
    expect(result).toEqual({ name: 'backup' });

    const [updateSql, updateParams] = mockQuery.mock.calls[0] as [string, string[]];
    expect(updateSql).toContain('UPDATE skynet.heartbeat_monitors');
    expect(updateSql).toContain('token_hash = $1');
    expect(updateParams[0]).toMatch(/^[a-f0-9]{64}$/);

    const [resolveSql, resolveParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(resolveSql).toContain("status = 'resolved'");
    expect(resolveParams[0]).toBe('heartbeat-missed-7');
  });

  it('returns null for an unknown token', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect(await recordPing(generateToken())).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe('checkHeartbeatMonitors (#694)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function monitorRow(overrides: Record<string, unknown>) {
    return {
      id: 1,
      name: 'backup',
      description: null,
      expected_interval_seconds: 3600,
      grace_seconds: 300,
      last_ping_at: new Date(Date.now() - 60_000).toISOString(),
      enabled: true,
      created_at: new Date().toISOString(),
      ...overrides,
    };
  }

  it('raises a deduped critical alert for an overdue monitor', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [monitorRow({ last_ping_at: new Date(Date.now() - 7200_000).toISOString() })],
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // alert upsert

    const alerting = await checkHeartbeatMonitors();
    expect(alerting).toEqual(['backup']);

    const [alertSql, alertParams] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(alertSql).toContain('INSERT INTO skynet.alerts');
    expect(alertSql).toContain("'critical'");
    expect(alertParams[2]).toBe('heartbeat-missed-1');
  });

  it('alerts when a monitor has never pinged', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [monitorRow({ last_ping_at: null })] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const alerting = await checkHeartbeatMonitors();
    expect(alerting).toEqual(['backup']);
    const alertParams = mockQuery.mock.calls[1][1] as unknown[];
    expect(String(alertParams[1])).toContain('never pinged');
  });

  it('resolves stale alerts for healthy and disabled monitors', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          monitorRow({ id: 1, name: 'healthy' }),
          monitorRow({ id: 2, name: 'off', enabled: false }),
        ],
      })
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const alerting = await checkHeartbeatMonitors();
    expect(alerting).toEqual([]);

    const resolves = mockQuery.mock.calls.filter(([sql]: [string]) =>
      String(sql).includes("status = 'resolved'")
    );
    expect(resolves).toHaveLength(2);
    expect(resolves.map(([, p]: [string, unknown[]]) => p[0])).toEqual([
      'heartbeat-missed-1',
      'heartbeat-missed-2',
    ]);
  });

  it('survives a missing alerts table (fire-and-forget)', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [monitorRow({ last_ping_at: new Date(Date.now() - 7200_000).toISOString() })],
      })
      .mockRejectedValueOnce(new Error('relation skynet.alerts does not exist'));

    await expect(checkHeartbeatMonitors()).resolves.toEqual(['backup']);
  });
});

describe('migration 137 — heartbeat_monitors table (#694)', () => {
  const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
  const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '137_heartbeat_monitors.up.sql'), 'utf-8');
  const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '137_heartbeat_monitors.down.sql'), 'utf-8');

  it('creates skynet.heartbeat_monitors with the columns the app writes', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.heartbeat_monitors\b/i);
    for (const column of [
      'name',
      'token_hash',
      'expected_interval_seconds',
      'grace_seconds',
      'last_ping_at',
      'enabled',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('uniquely indexes name and token_hash for upserts and lookups', () => {
    expect(upSql).toMatch(/CREATE\s+UNIQUE\s+INDEX[^\n]*\n?\s*ON\s+skynet\.heartbeat_monitors\s*\(\s*name\s*\)/i);
    expect(upSql).toMatch(/CREATE\s+UNIQUE\s+INDEX[^\n]*\n?\s*ON\s+skynet\.heartbeat_monitors\s*\(\s*token_hash\s*\)/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.heartbeat_monitors/i);
  });

  it('uses a sane default grace period', () => {
    expect(DEFAULT_GRACE_SECONDS).toBe(300);
  });
});
