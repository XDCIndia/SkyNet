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
