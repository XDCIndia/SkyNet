/**
 * #1213 — the merged node view: node table + the former operator summary.
 * Same conventions as stats-node-table.test.tsx: vitest runs in 'node', so
 * markup is asserted via react-dom/server renderToString and ordering via
 * the exported pure helpers.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import StatsNodeTable, { interleaveByRank } from '@/components/stats/StatsNodeTable';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { ValidatorSetCounts } from '@/lib/xdpos-panel';
import { measuredValue } from '@/lib/measured-contract';

const SEATED_A = '0x00ce9520a9b47db40f28d69c199d85daa7e15bab';
const SEATED_B = '0xc33a1ff762a6bcb2309698021cfee0b93efff976';
const STANDBY_A = '0x360b9a4f3cdb21d91c04af5b81d1051b2b1a6462';
const ZERO = '0x0000000000000000000000000000000000000000';

function makeNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-a',
    chainId: 2030,
    network: 'chain-2030',
    ip: '1.2.3.x',
    coinbase: null,
    clientType: 'geth',
    clientVersion: 'XDC/x/v1.17.8-xdc.14-eb5464a0/linux-amd64/go1.25.0',
    blockNumber: 100,
    blockHash: null,
    peers: 6,
    pending: 0,
    queued: null,
    lastSeen: '2026-10-20T13:12:29.000Z',
    gasPrice: null,
    latencyMs: 0,
    active: true,
    syncing: false,
    mining: null,
    uptimePercent: 100,
    propagationMs: 0,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...overrides,
  };
}

const validatorSet: ValidatorSetCounts = {
  chainId: 2030,
  active: 2,
  standby: 1,
  penalized: 0,
  epoch: 118,
  asOf: '2026-10-20T13:08:10.661Z',
  addresses: [SEATED_A, SEATED_B],
  standbyAddresses: [STANDBY_A],
};

const nodes = [
  // deliberately listed full-node first and with the highest block, so the
  // default block-desc sort alone would NOT put the masternode first
  makeNode({ name: 'freshsync', coinbase: ZERO, blockNumber: 101, pending: 1531 }),
  makeNode({ name: 'seal08', coinbase: SEATED_A, blockNumber: 100 }),
];

function render(extra: Partial<React.ComponentProps<typeof StatsNodeTable>> = {}) {
  return renderToString(
    <StatsNodeTable
      nodes={nodes}
      bestBlocks={{ 2030: 101 }}
      pageSize={25}
      listId={2030}
      validatorSetsByChain={{ 2030: validatorSet }}
      nowMs={Date.parse('2026-10-20T13:12:30.000Z')}
      {...extra}
    />
  );
}

describe('interleaveByRank (#1213)', () => {
  it('places an extra after the last node of its rank and before the next rank', () => {
    const rows = interleaveByRank(['s1', 's2', 'f1'], (n) => (n.startsWith('s') ? 0 : 3), [{ rank: 0, item: 'U' }], true);
    expect(rows.map((r) => r.item)).toEqual(['s1', 's2', 'U', 'f1']);
  });
  it('appends leftover extras only on the last page', () => {
    expect(interleaveByRank(['s1'], () => 0, [{ rank: 1, item: 'U' }], false).map((r) => r.item)).toEqual(['s1']);
    expect(interleaveByRank(['s1'], () => 0, [{ rank: 1, item: 'U' }], true).map((r) => r.item)).toEqual(['s1', 'U']);
  });
  it('never places an extra ahead of a pinned (rank -1) node', () => {
    const rows = interleaveByRank(['pinned-full', 's1'], (n) => (n === 'pinned-full' ? -1 : 0), [{ rank: 0, item: 'U' }], true);
    expect(rows.map((r) => r.item)).toEqual(['pinned-full', 's1', 'U']);
  });
});

describe('StatsNodeTable merged node view (#1213)', () => {
  it('renders a Role column and orders the seated masternode before the full node regardless of block sort', () => {
    const html = render();
    expect(html).toContain('>Role<');
    expect(html.indexOf('seal08')).toBeLessThan(html.indexOf('freshsync'));
    expect(html).toContain('>Seated<');
    expect(html).toContain('>Full node<');
  });

  it('renders every seated/standby masternode with no monitored node as a marked row in the same table', () => {
    const html = render();
    const rows = html.match(/data-testid="unmonitored-masternode-row"/g) ?? [];
    expect(rows).toHaveLength(2); // SEATED_B + STANDBY_A; SEATED_A is monitored by seal08
    expect(html).toContain('No monitored node');
    expect(html).toContain('>Standby<');
    // coinbase of the unmonitored masternode is shown truncated with a copy affordance
    expect(html).toContain(`Copy configured coinbase ${SEATED_B}`);
    expect(html).toContain(`Copy configured coinbase ${STANDBY_A}`);
  });

  it('states masternode coverage in the chain header band (ex operator summary)', () => {
    const html = render();
    expect(html).toContain('1/2 seated monitored');
    expect(html).toContain('0/1 standby');
    expect(html).toContain('epoch 118');
  });

  it('renders the Last sealed column from observed producers, "—" for a coinbase that sealed nothing', () => {
    const html = render({
      observedProducersByChain: {
        2030: measuredValue({
          chainId: 2030,
          producers: [{ miner: SEATED_A, blocks: 10, lastBlockNumber: 100, lastBlockTs: '2026-10-20T13:12:00.000Z' }],
          quorum: 2,
          windowStartBlock: 1,
          windowEndBlock: 100,
        }),
      },
    });
    expect(html).toContain('>Last sealed<');
    expect(html).toContain('#100');
    expect(html).toContain('30s ago');
    expect(html).toContain('No block sealed by this coinbase in the observed window');
  });

  it('renders "—" for an unreported coinbase, never a blank cell', () => {
    const html = renderToString(
      <StatsNodeTable nodes={[makeNode({ coinbase: null })]} bestBlocks={{}} pageSize={25} />
    );
    expect(html).toContain('This node has not reported its own coinbase');
  });

  it('txpool column: pending plus queued when measured, "— queued" when not', () => {
    const html = renderToString(
      <StatsNodeTable
        nodes={[makeNode({ name: 'q', pending: 12, queued: 3 }), makeNode({ name: 'nq', pending: 7, queued: null })]}
        bestBlocks={{}}
        pageSize={25}
      />
    );
    expect(html).toContain('3 queued');
    expect(html).toContain('— queued');
    expect(html).toContain('>7<');
  });

  it('chain header band carries the txpool summary (max/median, never a sum)', () => {
    const html = renderToString(
      <StatsNodeTable
        nodes={[makeNode({ name: 'a', pending: 10 }), makeNode({ name: 'b', pending: 30 }), makeNode({ name: 'c', pending: 20 })]}
        bestBlocks={{}}
        pageSize={25}
      />
    );
    expect(html).toContain('txpool pending max 30 · median 20');
    expect(html).not.toContain('max 60');
  });

  it('block age comes from the recent-blocks window; a height outside it is "— age"', () => {
    const html = render({
      recentByChain: { '2030': [{ number: 101, hash: null, miner: null, txCount: null, gasUsed: null, blockTs: '2026-10-20T13:12:20.000Z', firstSeenAt: null }] },
    });
    expect(html).toContain('10s old'); // freshsync at 101
    expect(html).toContain('— age'); // seal08 at 100, outside the window
  });

  it('uptime and propagation columns are measured-or-dash', () => {
    const html = renderToString(
      <StatsNodeTable nodes={[makeNode({ uptimePercent: null, propagationMs: null, latencyMs: null })]} bestBlocks={{}} pageSize={25} />
    );
    expect(html).toContain('Uptime not reported by this node');
    expect(html).toContain('— RPC');
  });

  it('each data cell carries a data-label for the narrow-screen card layout', () => {
    const html = render();
    for (const label of ['Node', 'Role', 'Coinbase', 'Client', 'Block', 'Peers', 'Txpool', 'Propagation', 'Uptime', 'Last sealed']) {
      expect(html).toContain(`data-label="${label}"`);
    }
    expect(html).toContain('class="stats-node-table');
  });

  it('without a validator set, role is "—" for every node and no unmonitored rows render', () => {
    const html = render({ validatorSetsByChain: undefined });
    expect(html).not.toContain('unmonitored-masternode-row');
    expect(html).toContain('masternode set —');
    expect(html).toContain('aria-label="Role: unmeasured"');
  });
});
