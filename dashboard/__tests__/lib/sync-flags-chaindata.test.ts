import { describe, it, expect } from 'vitest';
import { syncFlagsOf, chaindataSize, syncInfoLabel } from '@/lib/stats-row';

describe('syncFlagsOf', () => {
  it('prefers reported over name', () => {
    expect(syncFlagsOf({ name: 'x-sync-snap', syncMode: 'full' }).syncMode).toBe('full');
  });
  it('falls back to name tokens', () => {
    const f = syncFlagsOf({ name: 'geth-sync-archive-hash' });
    expect(f).toEqual({ syncMode: null, gcMode: 'archive', stateScheme: 'hash' });
    expect(syncFlagsOf({ name: 'erigon-net2040-snap-val' }).syncMode).toBe('snap');
  });
  it('label', () => {
    expect(syncInfoLabel(syncFlagsOf({ name: 'reth-snap-path' }))).toBe('snap · path');
    expect(syncInfoLabel(syncFlagsOf({ name: 'besu-1' }))).toBeNull();
  });
});

describe('chaindataSize', () => {
  const now = Date.parse('2026-01-01T00:10:00Z');
  const base = { dbChaindataSize: 100, lastHeartbeat: '2026-01-01T00:05:00Z', datadirBytes: 500 };
  it('reported when fresh', () => expect(chaindataSize(base, now)?.source).toBe('reported'));
  it('measured when heartbeat stale', () =>
    expect(chaindataSize({ ...base, lastHeartbeat: '2025-12-31T00:00:00Z' }, now)?.bytes).toBe(500));
  it('measured when not reported', () =>
    expect(chaindataSize({ ...base, dbChaindataSize: null }, now)?.source).toBe('measured'));
  it('null when nothing / no clock', () => {
    expect(chaindataSize({}, now)).toBeNull();
    expect(chaindataSize({ dbChaindataSize: 1, lastHeartbeat: base.lastHeartbeat }, null)).toBeNull();
  });
});

import { blockCellText } from '@/lib/stats-row';
describe('blockCellText', () => {
  it('head wins', () => expect(blockCellText({ blockNumber: 1500, syncing: true })).toBe((1500).toLocaleString()));
  it('syncing null head shows progress', () =>
    expect(blockCellText({ blockNumber: null, syncing: true, syncPercent: 41.6, syncTargetBlock: 522900 })).toBe(`syncing 42% → ${(522900).toLocaleString()}`));
  it('not syncing, no head', () => expect(blockCellText({ blockNumber: null })).toBe('—'));
});

import { buildClientSyncMatrix } from '@/lib/stats-row';

describe('buildClientSyncMatrix', () => {
  it('groups by client × sync; counts, sizes, ≥ (partial) and Unreported column', () => {
    const now = Date.UTC(2026, 0, 1);
    const fresh = new Date(now).toISOString();
    const m = buildClientSyncMatrix(
      [
        // two Geth snap·path: one sized (reported, fresh), one unsized
        { name: 'geth-a', clientType: 'geth', syncMode: 'snap', stateScheme: 'path', dbChaindataSize: 100, lastHeartbeat: fresh },
        { name: 'geth-b', clientType: 'geth', syncMode: 'snap', stateScheme: 'path' },
        // one Besu with no sync flags but a measured size
        { name: 'besu-a', clientType: 'besu', datadirBytes: 200 },
      ],
      now,
    );
    // columns: snap·path first, Unreported last
    expect(m.columns.map((c) => c.key)).toEqual(['snap · path', 'unreported']);
    expect(m.columns[1]!.unreported).toBe(true);
    // rows: Geth (2) before Besu (1)
    expect(m.rows.map((r) => r.key)).toEqual(['geth', 'besu']);
    const geth = m.rows[0]!;
    expect(geth.cells[0]).toMatchObject({ count: 2, sized: 1, bytes: 100 }); // partial ⇒ renderer shows ≥
    expect(geth.cells[1]!.count).toBe(0); // Geth has nothing Unreported
    expect(geth.total).toMatchObject({ count: 2, sized: 1, bytes: 100 });
    const besu = m.rows[1]!;
    expect(besu.cells[1]).toMatchObject({ count: 1, sized: 1, bytes: 200 }); // besu in Unreported col
    // footer grand total: 3 nodes, 2 sized, 300 bytes
    expect(m.footer.total).toMatchObject({ count: 3, sized: 2, bytes: 300 });
  });
});
