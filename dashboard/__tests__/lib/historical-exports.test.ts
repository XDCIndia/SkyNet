/**
 * Tests for lib/historical-exports.ts — Issue #697.
 *
 * Covers CSV serialization, date validation, path safety, and daily
 * snapshot generation (with the DB mocked and EXPORTS_DIR pointed at a
 * temp directory).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  isValidSnapshotDate,
  previousUtcDate,
  snapshotFileName,
  resolveSnapshotPath,
  toCsv,
  getExportsDir,
  generateDailySnapshot,
  runDueSnapshots,
} from '@/lib/historical-exports';
import { mockQuery } from '@/lib/test-utils';

describe('historical exports (#697)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('isValidSnapshotDate', () => {
    it('accepts real yyyy-mm-dd dates', () => {
      expect(isValidSnapshotDate('2026-07-27')).toBe(true);
      expect(isValidSnapshotDate('2024-02-29')).toBe(true); // leap day
    });

    it('rejects malformed or impossible dates', () => {
      expect(isValidSnapshotDate('2026-7-27')).toBe(false);
      expect(isValidSnapshotDate('2026-02-30')).toBe(false);
      expect(isValidSnapshotDate('2026-13-01')).toBe(false);
      expect(isValidSnapshotDate('27/07/2026')).toBe(false);
      expect(isValidSnapshotDate('')).toBe(false);
    });
  });

  describe('previousUtcDate', () => {
    it('returns the day before, across month boundaries', () => {
      expect(previousUtcDate(new Date('2026-07-27T03:00:00Z'))).toBe('2026-07-26');
      expect(previousUtcDate(new Date('2026-03-01T00:30:00Z'))).toBe('2026-02-28');
      expect(previousUtcDate(new Date('2027-01-01T12:00:00Z'))).toBe('2026-12-31');
    });
  });

  describe('snapshotFileName / getExportsDir', () => {
    it('builds a stable file name', () => {
      expect(snapshotFileName('network_health', '2026-07-26')).toBe('network_health_2026-07-26.csv');
    });

    it('honours EXPORTS_DIR with a cwd fallback', () => {
      expect(getExportsDir({ EXPORTS_DIR: '/var/lib/skynet/exports' })).toBe('/var/lib/skynet/exports');
      expect(getExportsDir({})).toBe(path.join(process.cwd(), 'exports'));
    });
  });

  describe('resolveSnapshotPath', () => {
    const dir = path.join(os.tmpdir(), 'skynet-exports-test');

    it('resolves plain names inside the exports dir', () => {
      const p = resolveSnapshotPath('network_health_2026-07-26.csv', dir);
      expect(p).toBe(path.join(dir, 'network_health_2026-07-26.csv'));
    });

    it('rejects traversal and absolute paths', () => {
      expect(() => resolveSnapshotPath('../secrets.csv', dir)).toThrow();
      expect(() => resolveSnapshotPath('a/../../b.csv', dir)).toThrow();
      expect(() => resolveSnapshotPath('/etc/passwd', dir)).toThrow();
    });
  });

  describe('toCsv', () => {
    it('serializes headers and rows, quoting commas/quotes/newlines', () => {
      const csv = toCsv(
        ['id', 'name', 'note'],
        [
          { id: 1, name: 'node,one', note: 'said "hi"' },
          { id: 2, name: 'node\ntwo', note: null },
        ]
      );
      expect(csv).toBe(
        'id,name,note\n' +
          '1,"node,one","said ""hi"""\n' +
          '2,"node\ntwo",\n'
      );
    });

    it('serializes Dates as ISO and objects as JSON', () => {
      const csv = toCsv(['ts', 'details'], [
        { ts: new Date('2026-07-26T10:00:00Z'), details: { a: 1 } },
      ]);
      expect(csv).toBe('ts,details\n2026-07-26T10:00:00.000Z,"{""a"":1}"\n');
    });

    it('emits just the header for empty result sets', () => {
      expect(toCsv(['a', 'b'], [])).toBe('a,b\n');
    });
  });

  describe('generateDailySnapshot', () => {
    let exportsDir: string;

    beforeEach(async () => {
      exportsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skynet-exports-'));
      process.env.EXPORTS_DIR = exportsDir;
    });

    afterEach(async () => {
      delete process.env.EXPORTS_DIR;
      await fs.rm(exportsDir, { recursive: true, force: true });
    });

    it('writes the CSV file and records metadata', async () => {
      const rows = [
        { id: 1, health_score: 98, collected_at: new Date('2026-07-26T10:00:00Z') },
        { id: 2, health_score: 97, collected_at: new Date('2026-07-26T10:05:00Z') },
      ];
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('FROM skynet.network_health')) return Promise.resolve({ rows });
        if (sql.includes('INSERT INTO skynet.export_snapshots')) {
          return Promise.resolve({
            rows: [{
              id: 'snap-1', dataset: 'network_health', snapshot_date: '2026-07-26',
              format: 'csv', row_count: 2, size_bytes: 100, sha256: 'abc',
              storage: 'local', path: 'x', created_at: new Date().toISOString(),
            }],
          });
        }
        // mirrorObjectToS3Sinks sink lookup — no sinks.
        return Promise.resolve({ rows: [] });
      });

      const snapshot = await generateDailySnapshot('network_health', '2026-07-26');
      expect(snapshot.dataset).toBe('network_health');
      expect(snapshot.snapshotDate).toBe('2026-07-26');

      const written = await fs.readFile(path.join(exportsDir, 'network_health_2026-07-26.csv'), 'utf8');
      const lines = written.trim().split('\n');
      expect(lines[0]).toContain('health_score');
      expect(lines).toHaveLength(3); // header + 2 rows

      // Date range sliced on the dataset's timestamp column.
      const selectCall = mockQuery.mock.calls.find((c) => String(c[0]).includes('FROM skynet.network_health'));
      expect(String(selectCall?.[0])).toContain("INTERVAL '1 day'");
      expect(selectCall?.[1]).toEqual(['2026-07-26']);
    });

    it('rejects invalid dates and unknown datasets', async () => {
      await expect(generateDailySnapshot('network_health', '2026-13-40')).rejects.toThrow();
      await expect(generateDailySnapshot('node_metrics' as any, '2026-07-26')).rejects.toThrow();
    });
  });

  describe('runDueSnapshots', () => {
    it('skips datasets whose snapshot already exists and tolerates failures', async () => {
      mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT id FROM skynet.export_snapshots')) {
          // network_health already has a snapshot for the target day.
          if (params?.[0] === 'network_health') return Promise.resolve({ rows: [{ id: 'snap-0' }] });
          return Promise.resolve({ rows: [] });
        }
        // consensus_health source table missing — must not throw out.
        if (sql.includes('FROM skynet.consensus_health')) {
          return Promise.reject(new Error('relation "skynet.consensus_health" does not exist'));
        }
        return Promise.resolve({ rows: [] });
      });

      const generated = await runDueSnapshots({ date: '2026-07-26' });
      expect(generated).toEqual([]);
    });
  });
});
