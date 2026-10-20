/**
 * Auto-archive of silent nodes (#1154).
 *
 * `archiveStaleNodes()` archives active nodes with no heartbeat for N days;
 * `restoreNode(id)` reverses it. Archiving never deletes data: it only sets
 * `archived_at` and `is_active=false`, which every fleet aggregate (counts,
 * verdict, scores) already excludes. Each action writes an audit entry.
 *
 * Period / opt-out: skynet.fleet_archive_settings (migration 275); with no
 * settings row the env NODE_ARCHIVE_AFTER_DAYS (default 14) applies.
 * The scheduled job itself is default-off (JOB_NODE_ARCHIVE_ENABLED).
 */

import { query, queryAll } from '@/lib/db';
import { auditLog } from '@/services/audit-log';
import {
  ARCHIVE_STALE_NODES_SQL,
  LIST_ARCHIVED_NODES_SQL,
  NODE_ARCHIVE_SETTINGS_SQL,
  NODE_ARCHIVE_SETTINGS_UPSERT_SQL,
  RESTORE_NODE_SQL,
} from '@/lib/db/queries/node-archive';

export const DEFAULT_ARCHIVE_AFTER_DAYS = 14;
export const MAX_ARCHIVE_AFTER_DAYS = 3650;

export interface ArchiveSettings {
  archiveEnabled: boolean;
  archiveAfterDays: number;
}

export function clampArchiveDays(value: unknown, fallback = DEFAULT_ARCHIVE_AFTER_DAYS): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_ARCHIVE_AFTER_DAYS ? n : fallback;
}

export async function getArchiveSettings(): Promise<ArchiveSettings> {
  const envDays = clampArchiveDays(process.env.NODE_ARCHIVE_AFTER_DAYS);
  try {
    const rows = await queryAll<{ archive_enabled: boolean; archive_after_days: number }>(NODE_ARCHIVE_SETTINGS_SQL);
    if (rows[0]) {
      return { archiveEnabled: rows[0].archive_enabled, archiveAfterDays: clampArchiveDays(rows[0].archive_after_days, envDays) };
    }
  } catch (err: any) {
    // Table missing (migration 275 not applied) — fall back to env defaults.
    if (!String(err?.message ?? '').includes('does not exist')) throw err;
  }
  return { archiveEnabled: true, archiveAfterDays: envDays };
}

export async function updateArchiveSettings(patch: { archiveEnabled?: boolean; archiveAfterDays?: number }): Promise<ArchiveSettings> {
  const result = await query(NODE_ARCHIVE_SETTINGS_UPSERT_SQL, [
    patch.archiveEnabled ?? null,
    patch.archiveAfterDays ?? null,
  ]);
  const row = result.rows[0];
  return { archiveEnabled: row.archive_enabled, archiveAfterDays: row.archive_after_days };
}

export interface ArchiveResult {
  skipped: boolean;
  afterDays: number;
  archived: Array<{ id: string; name: string }>;
}

/** Archive every active node silent for the configured period. No-op when opted out. */
export async function archiveStaleNodes(afterDaysOverride?: number): Promise<ArchiveResult> {
  const settings = await getArchiveSettings();
  const afterDays = afterDaysOverride ?? settings.archiveAfterDays;
  if (!settings.archiveEnabled) return { skipped: true, afterDays, archived: [] };

  const result = await query(ARCHIVE_STALE_NODES_SQL, [afterDays]);
  const archived = result.rows.map((r: any) => ({ id: String(r.id), name: String(r.name) }));
  for (const node of archived) {
    await auditLog({
      actor: 'system:node-archive',
      action: 'node.archive',
      targetType: 'node',
      targetId: node.id,
      targetName: node.name,
      metadata: { afterDays },
    });
  }
  return { skipped: false, afterDays, archived };
}

/** Restore an archived node; returns null when the node is not archived. */
export async function restoreNode(
  id: string,
  actor = 'system',
  meta: { ipAddress?: string; userAgent?: string } = {},
): Promise<{ id: string; name: string } | null> {
  const result = await query(RESTORE_NODE_SQL, [id]);
  const row = result.rows[0];
  if (!row) return null;
  await auditLog({
    actor,
    action: 'node.restore',
    targetType: 'node',
    targetId: String(row.id),
    targetName: String(row.name),
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });
  return { id: String(row.id), name: String(row.name) };
}

export async function listArchivedNodes() {
  return queryAll(LIST_ARCHIVED_NODES_SQL);
}
