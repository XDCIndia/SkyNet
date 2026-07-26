/**
 * Engine-level tests for the silence + inhibition hooks (Issue #496) in the
 * canonical engine, lib/alert-engine.ts. Ported from the deleted
 * alert-trigger-engine-silences.test.ts (the old engine was consolidated
 * away in #498).
 *
 * The engine uses the `query` helper from @/lib/db, intercepted by the
 * vi.mock('@/lib/db', …) in lib/test-utils — queries are served by
 * mockQuery. The mock implementation below routes by SQL text so tests are
 * independent of query ordering inside the engine.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runAlertEngine } from '@/lib/alert-engine';
import { mockQuery } from '@/lib/test-utils';

// Delivery stage + WS broadcast are mocked — these tests assert what the
// evaluator inserts, not the delivery internals.
vi.mock('@/lib/websocket', () => ({
  broadcastAlert: vi.fn(),
}));

vi.mock('@/lib/alert-delivery', () => ({
  deliverAlert: vi.fn().mockResolvedValue({
    success: true,
    channelsAttempted: 1,
    channelsSucceeded: 1,
  }),
}));

// ---------------------------------------------------------------------------
// SQL-text-routed mock
// ---------------------------------------------------------------------------

const PEER_RULE = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Peer drop',
  node_id: null,
  condition_type: 'peer_count',
  threshold_value: 2,
  duration_minutes: 5,
  severity: 'warning',
  cooldown_minutes: 30,
};

const OFFLINE_RULE = {
  id: '33333333-3333-3333-3333-333333333333',
  name: 'Node offline',
  node_id: null,
  condition_type: 'node_offline',
  threshold_value: 5,
  duration_minutes: 5,
  severity: 'critical',
  cooldown_minutes: 30,
};

const PEER_DROP_SAMPLE = {
  node_id: 'devnet-node-1',
  node_name: 'devnet-node-1',
  last_heartbeat: new Date(),
  block_height: 100,
  peer_count: 0, // breaching (< 2)
  cpu_percent: 10,
  memory_percent: 10,
  disk_percent: 10,
  last_metric_at: new Date(),
  fleet_max_height: 100,
};

const OFFLINE_SAMPLE = {
  ...PEER_DROP_SAMPLE,
  node_id: 'node-x',
  node_name: 'node-x',
  last_heartbeat: null, // never heartbeated → offline
  peer_count: 10,
};

interface MockState {
  rules?: any[];
  samples?: any[];
  silenceRows?: any[];
  inhibitionRows?: any[];
}

function installMock(state: MockState) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
      return { rows: state.rules ?? [PEER_RULE] };
    }
    if (sql.includes('WITH latest AS')) {
      return { rows: state.samples ?? [PEER_DROP_SAMPLE] };
    }
    if (sql.includes('FROM skynet.alert_silences')) {
      return { rows: state.silenceRows ?? [] };
    }
    if (sql.includes('FROM skynet.alerts') && sql.includes('rule_type = ANY')) {
      return { rows: state.inhibitionRows ?? [] };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      return { rows: [] }; // dedup/cooldown: nothing recent
    }
    if (sql.includes('INSERT INTO skynet.alerts')) {
      return { rows: [{ id: 42 }] };
    }
    // resolveRecovered + last_triggered_at updates
    return { rows: [] };
  });
}

function insertCalls(): any[][] {
  return mockQuery.mock.calls.filter(
    ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// ---------------------------------------------------------------------------
// Silence suppression end-to-end (engine path)
// ---------------------------------------------------------------------------

describe('alert engine — silences', () => {
  it('suppresses a silenced alert entirely (no skynet.alerts insert)', async () => {
    installMock({
      silenceRows: [
        {
          id: 5,
          matchers: [{ name: 'node_id', value: '^devnet-', is_regex: true }],
          starts_at: new Date(Date.now() - 60_000).toISOString(),
          ends_at: new Date(Date.now() + 3_600_000).toISOString(),
          reason: 'devnet fleet upgrade',
          created_by: 'ops',
        },
      ],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(0);
  });

  it('does not suppress when the silence matches different labels', async () => {
    installMock({
      silenceRows: [
        {
          id: 6,
          matchers: [{ name: 'type', value: 'sync_stall' }],
          starts_at: new Date(Date.now() - 60_000).toISOString(),
          ends_at: new Date(Date.now() + 3_600_000).toISOString(),
          reason: 'stalls only',
          created_by: 'ops',
        },
      ],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
  });

  it('auto-expires: an expired silence no longer suppresses', async () => {
    installMock({
      silenceRows: [
        {
          id: 7,
          matchers: [{ name: 'node_id', value: '^devnet-', is_regex: true }],
          starts_at: new Date(Date.now() - 3_600_000).toISOString(),
          ends_at: new Date(Date.now() - 60_000).toISOString(), // expired
          reason: 'old window',
          created_by: 'ops',
        },
      ],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
  });

  it('fails open when the silences table is missing (migration not applied)', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_rules') && sql.includes('is_active')) {
        return { rows: [PEER_RULE] };
      }
      if (sql.includes('WITH latest AS')) return { rows: [PEER_DROP_SAMPLE] };
      if (sql.includes('FROM skynet.alert_silences')) {
        throw new Error('relation "skynet.alert_silences" does not exist');
      }
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 42 }] };
      return { rows: [] };
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Inhibition: node_down / node_offline suppresses peer drop for same node
// ---------------------------------------------------------------------------

describe('alert engine — inhibition', () => {
  it('inhibits peer_count while a node_down alert is active for the node', async () => {
    installMock({
      inhibitionRows: [{ '?column?': 1 }],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(0);
  });

  it('fires peer_count when no node_down alert is active', async () => {
    installMock({
      inhibitionRows: [],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
    expect(insertCalls()[0]?.[1]).toContain('peer_count');
  });

  it('fires node_offline itself — inhibition never blocks the source alert', async () => {
    installMock({
      rules: [OFFLINE_RULE],
      samples: [OFFLINE_SAMPLE],
      inhibitionRows: [{ '?column?': 1 }],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
    expect(insertCalls()[0]?.[1]).toContain('node_offline');
  });
});
