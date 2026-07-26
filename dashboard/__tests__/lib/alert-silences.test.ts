/**
 * Unit tests for lib/alert-silences.ts (Issue #496)
 *
 * Pure matcher/expiry logic — no DB. Covers:
 *  - exact + regex matcher semantics (AND across matchers)
 *  - unknown / missing labels never match
 *  - invalid regex never matches (instead of throwing)
 *  - active window boundaries [starts_at, ends_at)
 *  - inhibition type map (node_down → peer_drop, sync_stall)
 */

import { describe, it, expect } from 'vitest';
import {
  matchesSilence,
  isSilenceActive,
  matchesAnySilence,
  INHIBITED_BY_NODE_DOWN,
  NODE_DOWN_TYPES,
  AlertSilence,
} from '@/lib/alert-silences';

const labels = {
  node_id: 'devnet-node-1',
  type: 'peer_drop',
  severity: 'warning',
  fingerprint: 'devnet-node-1',
};

// ---------------------------------------------------------------------------
// matchesSilence
// ---------------------------------------------------------------------------

describe('matchesSilence', () => {
  it('matches a single exact matcher', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: 'devnet-node-1' }], labels)
    ).toBe(true);
  });

  it('does not match when the value differs', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: 'mainnet-node-9' }], labels)
    ).toBe(false);
  });

  it('exact matcher is a full-string match, not a substring', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: 'devnet-node' }], labels)
    ).toBe(false);
  });

  it('supports regex matchers (fleet-wide silence)', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: '^devnet-', is_regex: true }], labels)
    ).toBe(true);
    expect(
      matchesSilence([{ name: 'node_id', value: '^mainnet-', is_regex: true }], labels)
    ).toBe(false);
  });

  it('ANDs multiple matchers — all must match', () => {
    expect(
      matchesSilence(
        [
          { name: 'node_id', value: '^devnet-', is_regex: true },
          { name: 'type', value: 'peer_drop' },
        ],
        labels
      )
    ).toBe(true);

    // right node, wrong alert type
    expect(
      matchesSilence(
        [
          { name: 'node_id', value: '^devnet-', is_regex: true },
          { name: 'type', value: 'sync_stall' },
        ],
        labels
      )
    ).toBe(false);
  });

  it('matches on severity and fingerprint labels', () => {
    expect(matchesSilence([{ name: 'severity', value: 'warning' }], labels)).toBe(true);
    expect(
      matchesSilence(
        [{ name: 'fingerprint', value: 'divergence:\\d+', is_regex: true }],
        { ...labels, fingerprint: 'divergence:12345' }
      )
    ).toBe(true);
  });

  it('never matches an empty matcher list', () => {
    expect(matchesSilence([], labels)).toBe(false);
  });

  it('never matches a label the alert does not have', () => {
    expect(
      matchesSilence([{ name: 'fingerprint', value: 'x' }], { type: 'peer_drop' })
    ).toBe(false);
  });

  it('treats an invalid regex as non-matching instead of throwing', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: '([unclosed', is_regex: true }], labels)
    ).toBe(false);
  });

  it('regex metacharacters in exact matchers are literal', () => {
    expect(
      matchesSilence([{ name: 'node_id', value: 'devnet.node.1' }], labels)
    ).toBe(false);
    expect(
      matchesSilence([{ name: 'node_id', value: 'devnet.node.1' }], {
        ...labels,
        node_id: 'devnet.node.1',
      })
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isSilenceActive — expiry semantics
// ---------------------------------------------------------------------------

describe('isSilenceActive', () => {
  const now = new Date('2026-01-01T12:00:00Z');

  it('is active inside [starts_at, ends_at)', () => {
    expect(
      isSilenceActive(
        { starts_at: '2026-01-01T11:00:00Z', ends_at: '2026-01-01T18:00:00Z' },
        now
      )
    ).toBe(true);
  });

  it('is inactive before starts_at (scheduled silence)', () => {
    expect(
      isSilenceActive(
        { starts_at: '2026-01-01T13:00:00Z', ends_at: '2026-01-01T18:00:00Z' },
        now
      )
    ).toBe(false);
  });

  it('auto-expires at ends_at (boundary is exclusive)', () => {
    expect(
      isSilenceActive(
        { starts_at: '2026-01-01T11:00:00Z', ends_at: '2026-01-01T12:00:00Z' },
        now
      )
    ).toBe(false);
  });

  it('is active exactly at starts_at (boundary is inclusive)', () => {
    expect(
      isSilenceActive(
        { starts_at: '2026-01-01T12:00:00Z', ends_at: '2026-01-01T18:00:00Z' },
        now
      )
    ).toBe(true);
  });

  it('accepts Date objects as well as ISO strings', () => {
    expect(
      isSilenceActive(
        {
          starts_at: new Date('2026-01-01T11:00:00Z'),
          ends_at: new Date('2026-01-01T18:00:00Z'),
        },
        now
      )
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// matchesAnySilence
// ---------------------------------------------------------------------------

describe('matchesAnySilence', () => {
  const now = new Date('2026-01-01T12:00:00Z');

  const activeMatch: AlertSilence = {
    id: 1,
    matchers: [{ name: 'node_id', value: '^devnet-', is_regex: true }],
    starts_at: '2026-01-01T11:00:00Z',
    ends_at: '2026-01-01T18:00:00Z',
    reason: 'devnet upgrade',
    created_by: 'ops',
  };

  it('returns the first active matching silence', () => {
    expect(matchesAnySilence([activeMatch], labels, now)?.id).toBe(1);
  });

  it('skips expired silences even when matchers fit', () => {
    const expired = { ...activeMatch, id: 2, ends_at: '2026-01-01T11:30:00Z' };
    expect(matchesAnySilence([expired], labels, now)).toBeNull();
  });

  it('skips future silences even when matchers fit', () => {
    const future = { ...activeMatch, id: 3, starts_at: '2026-01-01T13:00:00Z' };
    expect(matchesAnySilence([future], labels, now)).toBeNull();
  });

  it('skips non-matching silences and finds a later match', () => {
    const otherNode: AlertSilence = {
      ...activeMatch,
      id: 4,
      matchers: [{ name: 'node_id', value: 'mainnet-node-9' }],
    };
    expect(matchesAnySilence([otherNode, activeMatch], labels, now)?.id).toBe(1);
  });

  it('returns null with no silences', () => {
    expect(matchesAnySilence([], labels, now)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Inhibition map
// ---------------------------------------------------------------------------

describe('inhibition rules', () => {
  it('node_down / node_offline inhibit peer_drop and sync_stall', () => {
    expect(INHIBITED_BY_NODE_DOWN).toContain('peer_drop');
    expect(INHIBITED_BY_NODE_DOWN).toContain('sync_stall');
    expect(NODE_DOWN_TYPES).toContain('node_down');
    expect(NODE_DOWN_TYPES).toContain('node_offline');
  });

  it('does not inhibit independent alert types', () => {
    expect(INHIBITED_BY_NODE_DOWN).not.toContain('node_offline');
    expect(INHIBITED_BY_NODE_DOWN).not.toContain('block_divergence');
  });
});
