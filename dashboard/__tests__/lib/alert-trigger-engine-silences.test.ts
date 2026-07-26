/**
 * Engine-level tests for silence + inhibition hooks in
 * lib/alert-trigger-engine.ts (Issue #496)
 *
 * The engine allocates its own `new Pool()` at module load, intercepted by
 * the `vi.mock('pg', …)` in lib/test-utils — queries are served by
 * mockPgClient. The mock implementation below routes by SQL text so tests
 * are independent of query ordering inside the engine.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runAlertEngine } from '@/lib/alert-trigger-engine';
import { mockPgClient } from '@/lib/test-utils';

// ---------------------------------------------------------------------------
// SQL-text-routed mock
// ---------------------------------------------------------------------------

interface MockState {
  peerDropRows?: any[];
  offlineRows?: any[];
  silenceRows?: any[];
  inhibitionRows?: any[];
}

function installMock(state: MockState) {
  mockPgClient.query.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO skynet.alerts')) {
      return { rows: [{ id: 42 }] };
    }
    if (sql.includes('FROM skynet.alert_silences')) {
      return { rows: state.silenceRows ?? [] };
    }
    if (sql.includes('FROM skynet.alerts') && sql.includes('rule_type = ANY')) {
      return { rows: state.inhibitionRows ?? [] };
    }
    if (sql.includes('FROM skynet.alerts')) {
      return { rows: [] }; // cooldown: nothing recent
    }
    if (sql.includes('last_heartbeat')) {
      return { rows: state.offlineRows ?? [] };
    }
    if (sql.includes('DISTINCT ON') && sql.includes('peer_count')) {
      return { rows: state.peerDropRows ?? [] };
    }
    // sync stall + block divergence: no candidates
    return { rows: [] };
  });
}

function insertCalls(): any[][] {
  return mockPgClient.query.mock.calls.filter(
    ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
  );
}

const PEER_DROP_NODE = {
  node_id: 'devnet-node-1',
  node_name: 'devnet-node-1',
  peer_count: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPgClient.query.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// ---------------------------------------------------------------------------
// Silence suppression end-to-end (engine path)
// ---------------------------------------------------------------------------

describe('alert engine — silences', () => {
  it('suppresses a silenced alert entirely (no skynet.alerts insert)', async () => {
    installMock({
      peerDropRows: [PEER_DROP_NODE],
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
      peerDropRows: [PEER_DROP_NODE],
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
      peerDropRows: [PEER_DROP_NODE],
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
    mockPgClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.alert_silences')) {
        throw new Error('relation "skynet.alert_silences" does not exist');
      }
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: [{ id: 42 }] };
      if (sql.includes('DISTINCT ON') && sql.includes('peer_count')) {
        return { rows: [PEER_DROP_NODE] };
      }
      return { rows: [] };
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Inhibition: node_down / node_offline suppresses peer_drop for same node
// ---------------------------------------------------------------------------

describe('alert engine — inhibition', () => {
  it('inhibits peer_drop while a node_down alert is active for the node', async () => {
    installMock({
      peerDropRows: [PEER_DROP_NODE],
      inhibitionRows: [{ '?column?': 1 }],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(0);
  });

  it('fires peer_drop when no node_down alert is active', async () => {
    installMock({
      peerDropRows: [PEER_DROP_NODE],
      inhibitionRows: [],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
    expect(insertCalls()[0]?.[1]).toContain('peer_drop');
  });

  it('fires node_offline itself — inhibition never blocks the source alert', async () => {
    installMock({
      offlineRows: [
        { node_id: 'node-x', node_name: 'node-x', last_heartbeat: null },
      ],
    });

    await runAlertEngine();

    expect(insertCalls()).toHaveLength(1);
    expect(insertCalls()[0]?.[1]).toContain('node_offline');
  });
});
