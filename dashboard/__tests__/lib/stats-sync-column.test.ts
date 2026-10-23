/**
 * Tests for the sync-column feature (#1851):
 *   - ethstats-ingest: validSyncField validation + mapHello mapping
 *   - stats-row: syncInfoLabel + syncInfoTitle formatting
 *   - stats-payload: DB row → StatsNode mapping (sync_mode, gc_mode, state_scheme)
 */

import { describe, it, expect } from 'vitest';
import {
  validSyncField,
  VALID_SYNC_MODES,
  VALID_GC_MODES,
  VALID_STATE_SCHEMES,
  mapHello,
  type HelloPayload,
} from '@/lib/ethstats-ingest';
import { syncInfoLabel, syncInfoTitle } from '@/lib/stats-row';
import { buildNodesMessageData } from '@/lib/stats-payload';

// =============================================================================
// validSyncField
// =============================================================================

describe('validSyncField', () => {
  it('accepts known sync modes (case-insensitive)', () => {
    expect(validSyncField('snap', VALID_SYNC_MODES)).toBe('snap');
    expect(validSyncField('Snap', VALID_SYNC_MODES)).toBe('snap');
    expect(validSyncField('FULL', VALID_SYNC_MODES)).toBe('full');
    expect(validSyncField('fast', VALID_SYNC_MODES)).toBe('fast');
  });

  it('rejects unknown sync modes', () => {
    expect(validSyncField('light', VALID_SYNC_MODES)).toBeUndefined();
    expect(validSyncField('unknown', VALID_SYNC_MODES)).toBeUndefined();
    expect(validSyncField('', VALID_SYNC_MODES)).toBeUndefined();
  });

  it('accepts known gc modes', () => {
    expect(validSyncField('full', VALID_GC_MODES)).toBe('full');
    expect(validSyncField('archive', VALID_GC_MODES)).toBe('archive');
  });

  it('rejects unknown gc modes', () => {
    expect(validSyncField('pruned', VALID_GC_MODES)).toBeUndefined();
  });

  it('accepts known state schemes', () => {
    expect(validSyncField('hash', VALID_STATE_SCHEMES)).toBe('hash');
    expect(validSyncField('path', VALID_STATE_SCHEMES)).toBe('path');
    expect(validSyncField('PATH', VALID_STATE_SCHEMES)).toBe('path');
  });

  it('rejects unknown state schemes', () => {
    expect(validSyncField('snapshot', VALID_STATE_SCHEMES)).toBeUndefined();
  });

  it('returns undefined for undefined input', () => {
    expect(validSyncField(undefined, VALID_SYNC_MODES)).toBeUndefined();
  });
});

// =============================================================================
// mapHello — sync fields
// =============================================================================

describe('mapHello sync fields', () => {
  const base: HelloPayload = {
    id: 'node1',
    info: { net: '50' },
    secret: 'x',
  };

  it('maps all three fields when present and valid', () => {
    const rec = mapHello({
      ...base,
      info: { ...base.info, syncMode: 'snap', gcMode: 'archive', stateScheme: 'path' },
    });
    expect(rec.syncMode).toBe('snap');
    expect(rec.gcMode).toBe('archive');
    expect(rec.stateScheme).toBe('path');
  });

  it('returns undefined for all three when old client omits them', () => {
    const rec = mapHello(base);
    expect(rec.syncMode).toBeUndefined();
    expect(rec.gcMode).toBeUndefined();
    expect(rec.stateScheme).toBeUndefined();
  });

  it('ignores invalid values (not in allowed set)', () => {
    const rec = mapHello({
      ...base,
      info: { ...base.info, syncMode: 'light', gcMode: 'pruned', stateScheme: 'snapshot' },
    });
    expect(rec.syncMode).toBeUndefined();
    expect(rec.gcMode).toBeUndefined();
    expect(rec.stateScheme).toBeUndefined();
  });

  it('normalises values to lowercase', () => {
    const rec = mapHello({
      ...base,
      info: { ...base.info, syncMode: 'SNAP', gcMode: 'Archive', stateScheme: 'Path' },
    });
    expect(rec.syncMode).toBe('snap');
    expect(rec.gcMode).toBe('archive');
    expect(rec.stateScheme).toBe('path');
  });
});

// =============================================================================
// syncInfoLabel
// =============================================================================

describe('syncInfoLabel', () => {
  it('formats snap · path (no gcMode shown when full)', () => {
    expect(syncInfoLabel({ syncMode: 'snap', gcMode: 'full', stateScheme: 'path' })).toBe('snap · path');
  });

  it('shows archive when gcMode is not full', () => {
    expect(syncInfoLabel({ syncMode: 'full', gcMode: 'archive', stateScheme: 'hash' })).toBe('full · archive · hash');
  });

  it('omits stateScheme when absent', () => {
    expect(syncInfoLabel({ syncMode: 'fast', gcMode: null, stateScheme: null })).toBe('fast');
  });

  it('returns null when all fields are absent', () => {
    expect(syncInfoLabel({ syncMode: null, gcMode: null, stateScheme: null })).toBeNull();
    expect(syncInfoLabel({})).toBeNull();
  });

  it('handles only stateScheme present', () => {
    expect(syncInfoLabel({ syncMode: null, gcMode: null, stateScheme: 'path' })).toBe('path');
  });
});

// =============================================================================
// syncInfoTitle
// =============================================================================

describe('syncInfoTitle', () => {
  it('formats a full title', () => {
    const title = syncInfoTitle({ syncMode: 'snap', gcMode: 'full', stateScheme: 'path' });
    expect(title).toContain('sync mode: snap');
    expect(title).toContain('gc mode: full');
    expect(title).toContain('state scheme: path');
  });

  it('returns fallback when no fields present', () => {
    expect(syncInfoTitle({ syncMode: null, gcMode: null, stateScheme: null })).toBe(
      'Sync info not reported by this node — old client'
    );
  });
});

// =============================================================================
// buildNodesMessageData — DB row → StatsNode mapping
// =============================================================================

describe('buildNodesMessageData sync fields', () => {
  const baseRow = {
    name: 'testnode',
    chain_id: 50,
    network: 'mainnet',
    node_ip: null,
    coinbase: null,
    client_type: 'geth',
    client_version: null,
    block_height: 100,
    block_hash: '0xabc',
    peer_count: 5,
    pending_tx: null,
    gas_price: null,
    gas_used: null,
    gas_limit: null,
    rpc_latency_ms: null,
    is_syncing: false,
    is_active: true,
    mining: null,
    uptime_percent: null,
    last_committed_number: null,
    last_committed_round: null,
    last_committed_hash: null,
    propagation_ms: null,
    location_lat: null,
    location_lng: null,
    location_country: null,
    last_seen: new Date(),
    tx_pool_queued: null,
  };

  it('passes sync_mode, gc_mode, state_scheme through to StatsNode', () => {
    const row = { ...baseRow, sync_mode: 'snap', gc_mode: 'full', state_scheme: 'path' };
    const result = buildNodesMessageData([row], []);
    const node = result.nodes[0]!;
    expect(node.syncMode).toBe('snap');
    expect(node.gcMode).toBe('full');
    expect(node.stateScheme).toBe('path');
  });

  it('passes null when columns absent (old client row)', () => {
    const result = buildNodesMessageData([baseRow], []);
    const node = result.nodes[0]!;
    expect(node.syncMode).toBeNull();
    expect(node.gcMode).toBeNull();
    expect(node.stateScheme).toBeNull();
  });
});
