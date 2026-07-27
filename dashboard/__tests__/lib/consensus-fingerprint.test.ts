/**
 * Unit tests for lib/consensus-fingerprint.ts (#429)
 *
 * Covers the pure fingerprint computation (canonicalization invariants) and
 * the cross-client comparison/report building. The JSON-RPC fetch helpers
 * are thin network wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  canonicalizeConsensusFields,
  compareConsensusFingerprints,
  computeConsensusFingerprint,
  fieldsFromRpcBlock,
  normalizeHex,
  normalizeQuantity,
  parseConsensusClients,
  type ClientConsensusSample,
  type ConsensusStateFields,
  type RpcBlock,
} from '@/lib/consensus-fingerprint';

const BASE_FIELDS: ConsensusStateFields = {
  blockNumber: 100,
  parentHash: '0xaaaa',
  stateRoot: '0xbbbb',
  transactionsRoot: '0xcccc',
  receiptsRoot: '0xdddd',
  gasUsed: '0x5208',
};

function sample(client: string, fields: ConsensusStateFields): ClientConsensusSample {
  return {
    client,
    ok: true,
    fields,
    fingerprint: computeConsensusFingerprint(fields),
    blockHash: '0xhash',
  };
}

describe('normalizeHex / normalizeQuantity', () => {
  it('strips 0x and lowercases', () => {
    expect(normalizeHex('0xAbCd')).toBe('abcd');
    expect(normalizeHex('ABCD')).toBe('abcd');
  });

  it('normalizes hex and decimal quantities to the same decimal string', () => {
    expect(normalizeQuantity('0x5208')).toBe('21000');
    expect(normalizeQuantity('21000')).toBe('21000');
    expect(normalizeQuantity('0X5208')).toBe('21000');
  });

  it('passes through unparseable quantities unchanged', () => {
    expect(normalizeQuantity('not-a-number')).toBe('not-a-number');
  });
});

describe('computeConsensusFingerprint', () => {
  it('is deterministic', () => {
    expect(computeConsensusFingerprint(BASE_FIELDS)).toBe(computeConsensusFingerprint(BASE_FIELDS));
    expect(computeConsensusFingerprint(BASE_FIELDS)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is insensitive to hex case and 0x prefixes', () => {
    const variant: ConsensusStateFields = {
      ...BASE_FIELDS,
      parentHash: 'AAAA',
      stateRoot: '0xBBBB',
    };
    expect(computeConsensusFingerprint(variant)).toBe(computeConsensusFingerprint(BASE_FIELDS));
  });

  it('treats hex and decimal gas quantities as identical', () => {
    const variant: ConsensusStateFields = { ...BASE_FIELDS, gasUsed: '21000' };
    expect(computeConsensusFingerprint(variant)).toBe(computeConsensusFingerprint(BASE_FIELDS));
  });

  it('is insensitive to validator ordering and case', () => {
    const a: ConsensusStateFields = { ...BASE_FIELDS, validators: ['0xOne', '0xTwo'] };
    const b: ConsensusStateFields = { ...BASE_FIELDS, validators: ['0xtwo', '0xone'] };
    expect(computeConsensusFingerprint(a)).toBe(computeConsensusFingerprint(b));
  });

  it('changes when any consensus field changes', () => {
    const base = computeConsensusFingerprint(BASE_FIELDS);
    for (const patch of [
      { stateRoot: '0xbeef' },
      { receiptsRoot: '0xbeef' },
      { transactionsRoot: '0xbeef' },
      { parentHash: '0xbeef' },
      { gasUsed: '0x5209' },
      { blockNumber: 101 },
      { epoch: 2 },
      { validators: ['0xOne'] },
    ]) {
      expect(computeConsensusFingerprint({ ...BASE_FIELDS, ...patch })).not.toBe(base);
    }
  });

  it('canonicalization has a fixed key order', () => {
    expect(canonicalizeConsensusFields(BASE_FIELDS)).toBe(
      canonicalizeConsensusFields({ ...BASE_FIELDS })
    );
  });
});

describe('fieldsFromRpcBlock', () => {
  it('maps an RPC block and parses the hex block number', () => {
    const block: RpcBlock = {
      number: '0x64',
      hash: '0xhash',
      parentHash: '0xaaaa',
      stateRoot: '0xbbbb',
      transactionsRoot: '0xcccc',
      receiptsRoot: '0xdddd',
      gasUsed: '0x5208',
    };
    const fields = fieldsFromRpcBlock(block);
    expect(fields.blockNumber).toBe(100);
    expect(fields.stateRoot).toBe('0xbbbb');
    expect(fields.epoch).toBeNull();
  });
});

describe('compareConsensusFingerprints', () => {
  it('returns unattested with fewer than two successful samples', () => {
    const none = compareConsensusFingerprints([]);
    expect(none.status).toBe('unattested');
    expect(none.agreementRatio).toBe(0);

    const one = compareConsensusFingerprints([
      sample('geth', BASE_FIELDS),
      { client: 'erigon', ok: false, error: 'timeout' },
    ]);
    expect(one.status).toBe('unattested');
    expect(one.failedClients).toEqual(['erigon']);
    expect(one.majorityFingerprint).toBe(computeConsensusFingerprint(BASE_FIELDS));
  });

  it('returns agreement when all clients share the fingerprint', () => {
    const report = compareConsensusFingerprints(
      [sample('geth', BASE_FIELDS), sample('erigon', BASE_FIELDS), sample('reth', BASE_FIELDS)],
      100
    );
    expect(report.status).toBe('agreement');
    expect(report.agreementRatio).toBe(1);
    expect(report.severity).toBe('info');
    expect(report.divergentClients).toEqual([]);
    expect(report.fieldDivergences).toEqual([]);
    expect(report.blockNumber).toBe(100);
  });

  it('flags a single divergent client as warning and attributes the field', () => {
    const diverged: ConsensusStateFields = { ...BASE_FIELDS, receiptsRoot: '0xbeef' };
    const report = compareConsensusFingerprints([
      sample('geth', BASE_FIELDS),
      sample('erigon', BASE_FIELDS),
      sample('reth', diverged),
    ]);
    expect(report.status).toBe('divergence');
    expect(report.severity).toBe('warning');
    expect(report.divergentClients).toEqual(['reth']);
    expect(report.agreementRatio).toBeCloseTo(2 / 3);
    expect(report.groups).toHaveLength(2);
    expect(report.groups[0]!.clients).toEqual(['geth', 'erigon']);
    expect(report.fieldDivergences).toEqual([{ field: 'receiptsRoot', clients: ['reth'] }]);
  });

  it('flags the absence of a majority as critical', () => {
    const report = compareConsensusFingerprints([
      sample('geth', BASE_FIELDS),
      sample('erigon', { ...BASE_FIELDS, stateRoot: '0xbeef' }),
    ]);
    expect(report.status).toBe('divergence');
    expect(report.severity).toBe('critical');
    expect(report.agreementRatio).toBeCloseTo(0.5);
  });

  it('flags multiple divergent clients as critical', () => {
    const report = compareConsensusFingerprints([
      sample('geth', BASE_FIELDS),
      sample('erigon', BASE_FIELDS),
      sample('reth', { ...BASE_FIELDS, stateRoot: '0xbeef' }),
      sample('nethermind', { ...BASE_FIELDS, gasUsed: '0x1' }),
    ]);
    expect(report.severity).toBe('critical');
    expect(report.divergentClients.sort()).toEqual(['nethermind', 'reth']);
  });

  it('reports validator-set divergence against the majority', () => {
    const withValidators: ConsensusStateFields = { ...BASE_FIELDS, validators: ['0xA', '0xB'] };
    const report = compareConsensusFingerprints([
      sample('geth', withValidators),
      sample('erigon', withValidators),
      sample('reth', { ...withValidators, validators: ['0xA', '0xC'] }),
    ]);
    expect(report.fieldDivergences).toEqual([{ field: 'validators', clients: ['reth'] }]);
  });
});

describe('parseConsensusClients', () => {
  it('parses a JSON array of name/rpcUrl entries', () => {
    const clients = parseConsensusClients(
      JSON.stringify([
        { name: 'geth', rpcUrl: 'http://localhost:8545' },
        { name: 'erigon', rpcUrl: 'http://localhost:8547' },
      ])
    );
    expect(clients).toEqual([
      { name: 'geth', rpcUrl: 'http://localhost:8545' },
      { name: 'erigon', rpcUrl: 'http://localhost:8547' },
    ]);
  });

  it('returns an empty list for unset or invalid input', () => {
    expect(parseConsensusClients(undefined)).toEqual([]);
    expect(parseConsensusClients('not json')).toEqual([]);
    expect(parseConsensusClients('{"name":"geth"}')).toEqual([]);
  });

  it('drops malformed entries', () => {
    const clients = parseConsensusClients(
      JSON.stringify([{ name: 'geth', rpcUrl: 'http://x' }, { name: 'no-url' }, null])
    );
    expect(clients).toEqual([{ name: 'geth', rpcUrl: 'http://x' }]);
  });
});
