/**
 * Tests for issue #809 (D-02, P0) — /api/v1/health write-path probe.
 *
 * checkDatabase() only proves reads work. These tests cover
 * checkDatabaseWrite(), the new probe that performs a real, committed
 * upsert against the dedicated skynet.health_probe table (migration 220)
 * so a broken write path (full WAL disk, revoked INSERT/UPDATE grants,
 * read-only tablespace, etc.) can never hide behind a healthy read.
 *
 * A mocked pg client can only prove the *logic* is correct (probe succeeds
 * -> ok, probe throws -> fail, row missing -> degraded). It cannot prove a
 * real broken write path is detected — that demonstration is run
 * separately against a throwaway Postgres database (see PR description).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import { checkDatabaseWrite, buildHealthPayload } from '@/lib/health';
import { SELF_METRIC } from '@/lib/self-monitor';

describe('checkDatabaseWrite (#809/D-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports ok when the upsert commits and returns a row', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ checked_at: new Date().toISOString() }],
      rowCount: 1,
    });

    const result = await checkDatabaseWrite();

    expect(result.status).toBe('ok');
    expect(typeof result.latency_ms).toBe('number');
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO skynet.health_probe'));
  });

  it('reports fail with the reason when the write throws (e.g. revoked grant)', async () => {
    mockQuery.mockRejectedValue(
      new Error('permission denied for table health_probe')
    );

    const result = await checkDatabaseWrite();

    expect(result.status).toBe('fail');
    expect(String(result.detail)).toContain('permission denied');
  });

  it('reports fail when the write times out', async () => {
    vi.useFakeTimers();
    mockQuery.mockImplementation(() => new Promise(() => {})); // never resolves

    const promise = checkDatabaseWrite();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;

    expect(result.status).toBe('fail');
    expect(String(result.detail)).toContain('timeout');
    vi.useRealTimers();
  });

  it('reports degraded (not ok, not a crash) when migration 220 has not landed', async () => {
    mockQuery.mockRejectedValue(
      new Error('relation "skynet.health_probe" does not exist')
    );

    const result = await checkDatabaseWrite();

    expect(result.status).toBe('degraded');
    expect(String(result.detail)).toContain('migration 220');
  });

  it('reports degraded when the upsert affects no row', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });

    const result = await checkDatabaseWrite();

    expect(result.status).toBe('degraded');
  });
});

describe('buildHealthPayload folds db_write in as its own component (#809/D-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockAllHealthyExceptWrite(writeError: Error) {
    const now = new Date().toISOString();
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO skynet.health_probe')) throw writeError;
      if (sql.includes('FROM skynet.nodes')) return { rows: [{ node_count: '3' }] };
      if (sql.includes('MAX(collected_at) AS last_heartbeat')) return { rows: [{ last_heartbeat: now }] };
      if (sql.includes('skynet.self_metrics')) {
        return {
          rows: [{ metric: SELF_METRIC.COLLECTOR_LAST_CYCLE, value: 1000, detail: {}, updated_at: now }],
        };
      }
      if (sql.includes('MAX(block_height)')) return { rows: [{ last_block: '1', last_ingest: now }] };
      return { rows: [] };
    });
  }

  it('a broken write path with healthy reads reports degraded, never ok, and keeps db up', async () => {
    mockAllHealthyExceptWrite(new Error('permission denied for table health_probe'));

    const payload = await buildHealthPayload();

    expect(payload.status).toBe('degraded');
    expect(payload.status).not.toBe('ok');
    expect(payload.checks.db.status).toBe('ok');
    expect(payload.checks.db_write.status).toBe('fail');
    expect(payload.components.database).toBe('up');
    expect(payload.components.db_write).toBe('down');
  });

  it('a healthy write path alongside healthy reads keeps status ok-eligible', async () => {
    const now = new Date().toISOString();
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO skynet.health_probe')) {
        return { rows: [{ checked_at: now }], rowCount: 1 };
      }
      if (sql.includes('FROM skynet.nodes')) return { rows: [{ node_count: '3' }] };
      if (sql.includes('MAX(collected_at) AS last_heartbeat')) return { rows: [{ last_heartbeat: now }] };
      if (sql.includes('skynet.self_metrics')) {
        return {
          rows: [{ metric: SELF_METRIC.COLLECTOR_LAST_CYCLE, value: 1000, detail: {}, updated_at: now }],
        };
      }
      if (sql.includes('MAX(block_height)')) return { rows: [{ last_block: '1', last_ingest: now }] };
      return { rows: [] };
    });

    const payload = await buildHealthPayload();

    expect(payload.checks.db_write.status).toBe('ok');
    expect(payload.components.db_write).toBe('up');
  });
});
