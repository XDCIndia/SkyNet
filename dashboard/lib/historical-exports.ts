/**
 * Bulk historical exports — Issue #697.
 *
 * Generates daily CSV snapshots of SkyNet's node-health and consensus
 * history (Subsquid-style batch access for researchers). Each snapshot is
 * one UTC day of one dataset, written to EXPORTS_DIR on the dashboard host,
 * recorded in skynet.export_snapshots (migration 186) with row count, size
 * and SHA-256, and mirrored best-effort to every active S3 replication sink
 * (lib/replication-sinks.ts).
 *
 * The HistoricalExportScheduler background job (and the
 * /api/cron/export-snapshots endpoint) generates the previous UTC day's
 * snapshots once per day; POST /api/v1/exports/snapshots triggers ad-hoc
 * backfills for arbitrary dates. Downloads are served by
 * GET /api/v1/exports/snapshots/{id} with a path-traversal guard.
 *
 * Parquet is not produced yet — the export_snapshots.format column and the
 * SnapshotFormat union leave room for it without a schema change.
 */

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { ValidationError } from '@/lib/errors';
import {
  REPLICATION_DATASETS,
  REPLICATION_DATASET_NAMES,
  mirrorObjectToS3Sinks,
  type ReplicationDataset,
} from '@/lib/replication-sinks';

export type SnapshotFormat = 'csv';

export const SNAPSHOT_FORMATS: SnapshotFormat[] = ['csv'];
export const DEFAULT_EXPORT_LIMIT = 50;
export const MAX_EXPORT_LIMIT = 200;

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

/** Directory holding generated export files. */
export function getExportsDir(env: Record<string, string | undefined> = process.env): string {
  return env.EXPORTS_DIR || path.join(process.cwd(), 'exports');
}

/** Strict yyyy-mm-dd validation (calendar-checked by Date.parse). */
export function isValidSnapshotDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === date;
}

/** Previous UTC day as yyyy-mm-dd — the default daily snapshot target. */
export function previousUtcDate(now = new Date()): string {
  return new Date(now.getTime() - 24 * 60 * 60_000).toISOString().slice(0, 10);
}

export function snapshotFileName(dataset: string, date: string, format: SnapshotFormat = 'csv'): string {
  return `${dataset}_${date}.${format}`;
}

/**
 * Resolve an export file path inside the exports directory. Throws on any
 * name that would escape it (path traversal guard for the download route).
 */
export function resolveSnapshotPath(fileName: string, exportsDir = getExportsDir()): string {
  const dir = path.resolve(exportsDir);
  const resolved = path.resolve(dir, fileName);
  if (resolved !== path.join(dir, fileName) || !resolved.startsWith(dir + path.sep)) {
    throw new ValidationError('Invalid export file name', [
      { field: 'path', message: 'path traversal is not allowed', code: 'custom' },
    ]);
  }
  return resolved;
}

function csvField(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  const s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Serialize rows to CSV with a header line. RFC 4180-style quoting. */
export function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => csvField(row[c])).join(','));
  }
  return lines.join('\n') + '\n';
}

export function sha256Hex(body: string | Buffer): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

// ─────────────────────────────────────────────────────────────
// Snapshot records
// ─────────────────────────────────────────────────────────────

export interface ExportSnapshot {
  id: string;
  dataset: string;
  /** yyyy-mm-dd (UTC day covered). */
  snapshotDate: string;
  format: SnapshotFormat;
  rowCount: number;
  sizeBytes: number;
  sha256: string;
  storage: string;
  createdAt: string;
}

/** Internal shape including the on-disk path (never exposed by the API). */
export interface ExportSnapshotWithPath extends ExportSnapshot {
  path: string;
}

function mapSnapshotRow(row: any): ExportSnapshotWithPath {
  return {
    id: row.id,
    dataset: row.dataset,
    snapshotDate: new Date(row.snapshot_date).toISOString().slice(0, 10),
    format: row.format,
    rowCount: Number(row.row_count ?? 0),
    sizeBytes: Number(row.size_bytes ?? 0),
    sha256: row.sha256,
    storage: row.storage,
    path: row.path,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Public read shape: internal path stripped, download URL added. */
export function toPublicSnapshot(snap: ExportSnapshotWithPath): ExportSnapshot & { downloadUrl: string } {
  const { path: _path, ...rest } = snap;
  return { ...rest, downloadUrl: `/api/v1/exports/snapshots/${snap.id}` };
}

export async function listSnapshots(options: {
  dataset?: string;
  limit?: number;
} = {}): Promise<ExportSnapshotWithPath[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (options.dataset) {
    conditions.push(`dataset = $${values.length + 1}`);
    values.push(options.dataset);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_EXPORT_LIMIT, MAX_EXPORT_LIMIT));
  const res = await query(
    `SELECT * FROM skynet.export_snapshots ${where}
      ORDER BY snapshot_date DESC, dataset ASC
      LIMIT ${limit}`,
    values
  );
  return res.rows.map(mapSnapshotRow);
}

export async function getSnapshot(id: string): Promise<ExportSnapshotWithPath | null> {
  const res = await query(`SELECT * FROM skynet.export_snapshots WHERE id = $1`, [id]);
  return res.rows[0] ? mapSnapshotRow(res.rows[0]) : null;
}

// ─────────────────────────────────────────────────────────────
// Generation
// ─────────────────────────────────────────────────────────────

/**
 * Generate (or regenerate) the CSV snapshot of one dataset for one UTC day.
 * Idempotent: reruns replace the file and upsert the metadata row. S3
 * mirroring is best-effort — failures are alerted per sink (via
 * mirrorObjectToS3Sinks) and never fail the local snapshot.
 */
export async function generateDailySnapshot(
  dataset: ReplicationDataset,
  date: string
): Promise<ExportSnapshot> {
  const def = REPLICATION_DATASETS[dataset];
  if (!def) {
    throw new ValidationError(`Unknown dataset: ${dataset}`, [
      { field: 'dataset', message: `must be one of: ${REPLICATION_DATASET_NAMES.join(', ')}`, code: 'custom' },
    ]);
  }
  if (!isValidSnapshotDate(date)) {
    throw new ValidationError(`Invalid snapshot date: ${date}`, [
      { field: 'date', message: 'must be yyyy-mm-dd', code: 'custom' },
    ]);
  }

  const res = await query(
    `SELECT ${def.columns.join(', ')} FROM ${def.table}
      WHERE ${def.timestampColumn} >= $1::date
        AND ${def.timestampColumn} < ($1::date + INTERVAL '1 day')
      ORDER BY ${def.timestampColumn} ASC`,
    [date]
  );
  const rows: Record<string, unknown>[] = res.rows;

  const body = Buffer.from(toCsv(def.columns, rows), 'utf8');
  const fileName = snapshotFileName(dataset, date);
  const filePath = resolveSnapshotPath(fileName);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, body);

  const upsert = await query(
    `INSERT INTO skynet.export_snapshots
       (dataset, snapshot_date, format, row_count, size_bytes, sha256, storage, path)
     VALUES ($1, $2, 'csv', $3, $4, $5, 'local', $6)
     ON CONFLICT (dataset, snapshot_date, format) DO UPDATE
       SET row_count = EXCLUDED.row_count,
           size_bytes = EXCLUDED.size_bytes,
           sha256 = EXCLUDED.sha256,
           path = EXCLUDED.path,
           created_at = NOW()
     RETURNING *`,
    [dataset, date, rows.length, body.length, sha256Hex(body), filePath]
  );
  const snapshot = mapSnapshotRow(upsert.rows[0]);

  // Best-effort mirror to active S3 sinks — failures alert per sink and do
  // not fail the local snapshot (#697: sink failures must not block core ops).
  try {
    await mirrorObjectToS3Sinks(`exports/${fileName}`, body, 'text/csv');
  } catch (err) {
    logger.error('[Exports] S3 mirror failed', {
      dataset,
      date,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  logger.info('[Exports] snapshot generated', {
    dataset,
    date,
    rows: rows.length,
    sizeBytes: body.length,
  });
  return snapshot;
}

/**
 * Generate the previous UTC day's snapshots for every dataset, skipping
 * ones that already exist. One dataset's failure never blocks the others.
 * Pass `date` to backfill a specific day.
 */
export async function runDueSnapshots(options: { date?: string } = {}): Promise<ExportSnapshot[]> {
  const date = options.date ?? previousUtcDate();
  const generated: ExportSnapshot[] = [];

  for (const dataset of REPLICATION_DATASET_NAMES) {
    try {
      const existing = await query(
        `SELECT id FROM skynet.export_snapshots
          WHERE dataset = $1 AND snapshot_date = $2 AND format = 'csv'`,
        [dataset, date]
      );
      if (existing.rows.length > 0) continue;
      generated.push(await generateDailySnapshot(dataset, date));
    } catch (err) {
      // Tolerate the metadata table (migration 186) or a source table not
      // existing yet — log and move on to the next dataset.
      logger.error('[Exports] daily snapshot failed', {
        dataset,
        date,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return generated;
}
