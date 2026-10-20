import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const queryAll = vi.fn();
const auditLog = vi.fn().mockResolvedValue({ ok: true });
vi.mock('@/lib/db', () => ({ query: (...a: unknown[]) => query(...a), queryAll: (...a: unknown[]) => queryAll(...a) }));
vi.mock('@/services/audit-log', () => ({ auditLog: (...a: unknown[]) => auditLog(...a) }));

import { archiveStaleNodes, clampArchiveDays, restoreNode, getArchiveSettings } from '@/lib/node-archive';
import { ARCHIVE_STALE_NODES_SQL } from '@/lib/db/queries/node-archive';

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.NODE_ARCHIVE_AFTER_DAYS;
});

describe('archiveStaleNodes', () => {
  it('archives with the configured period and audits each node', async () => {
    queryAll.mockResolvedValueOnce([{ archive_enabled: true, archive_after_days: 30 }]);
    query.mockResolvedValueOnce({ rows: [{ id: 'n1', name: 'one' }, { id: 'n2', name: 'two' }] });
    const res = await archiveStaleNodes();
    expect(res.skipped).toBe(false);
    expect(query).toHaveBeenCalledWith(ARCHIVE_STALE_NODES_SQL, [30]);
    expect(res.archived).toHaveLength(2);
    expect(auditLog).toHaveBeenCalledTimes(2);
    expect(auditLog.mock.calls[0]![0]).toMatchObject({ action: 'node.archive', targetId: 'n1' });
  });

  it('does nothing when the organisation opted out', async () => {
    queryAll.mockResolvedValueOnce([{ archive_enabled: false, archive_after_days: 14 }]);
    const res = await archiveStaleNodes();
    expect(res).toEqual({ skipped: true, afterDays: 14, archived: [] });
    expect(query).not.toHaveBeenCalled();
  });

  it('falls back to env / 14 days when the settings table is missing', async () => {
    queryAll.mockRejectedValueOnce(new Error('relation "skynet.fleet_archive_settings" does not exist'));
    expect(await getArchiveSettings()).toEqual({ archiveEnabled: true, archiveAfterDays: 14 });
    process.env.NODE_ARCHIVE_AFTER_DAYS = '7';
    queryAll.mockResolvedValueOnce([]);
    expect((await getArchiveSettings()).archiveAfterDays).toBe(7);
  });

  it('never deletes: the SQL only updates archive columns', () => {
    expect(ARCHIVE_STALE_NODES_SQL).not.toMatch(/DELETE/i);
    expect(ARCHIVE_STALE_NODES_SQL).toMatch(/archived_at = NOW\(\)/);
  });
});

describe('restoreNode', () => {
  it('restores and audits an archived node', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 'n1', name: 'one' }] });
    expect(await restoreNode('n1', 'admin')).toEqual({ id: 'n1', name: 'one' });
    expect(auditLog.mock.calls[0]![0]).toMatchObject({ action: 'node.restore', actor: 'admin' });
  });

  it('returns null and writes no audit entry for a node that is not archived', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect(await restoreNode('n1')).toBeNull();
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe('clampArchiveDays', () => {
  it('accepts 1..3650 integers only', () => {
    expect(clampArchiveDays(30)).toBe(30);
    expect(clampArchiveDays(0)).toBe(14);
    expect(clampArchiveDays('x')).toBe(14);
    expect(clampArchiveDays(99999, 5)).toBe(5);
  });
});
