/**
 * Static guard for issue #679 — migration 199 creates the
 * skynet.chain_indexer_* storage the ChainIndexer background job
 * (lib/chain-indexer.ts) and the /api/v1/chain/* routes rely on, seeds the
 * two core decode contracts (XDCValidator masternode contract + Wrapped
 * XDC) and ships a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '199_chain_indexer.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '199_chain_indexer.down.sql'), 'utf-8');

describe('migration 199 — chain indexer tables (#679)', () => {
  it('creates the per-chain cursor/state table', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_indexer_state\b/i
    );
    for (const column of [
      'chain_id',
      'last_indexed_block',
      'last_indexed_hash',
      'chain_tip',
      'status',
      'last_error',
      'consecutive_failures',
      'last_run_at',
      'updated_at',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('creates the decode-contract registry and seeds the two core contracts', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_indexer_contracts\b/i
    );
    // XDC masternode validator contract + Wrapped XDC on mainnet (chain 50).
    expect(upSql).toContain('0x0000000000000000000000000000000000000088');
    expect(upSql).toContain('0x951857744785e80e2de051c32ee7b25f9c458c42');
    expect(upSql).toContain('Vote(address,address,uint256)');
    expect(upSql).toContain('Transfer(address,address,uint256)');
  });

  it('creates block/transaction/log tables with the columns the indexer writes', () => {
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_blocks\b/i);
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_transactions\b/i);
    expect(upSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.chain_logs\b/i);
    for (const column of [
      'hash',
      'parent_hash',
      'tx_count',
      'from_address',
      'to_address',
      'method_id',
      'log_index',
      'topic0',
      'topic3',
      'event_name',
      'decoded',
      'indexed_at',
    ]) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
    expect(upSql).toMatch(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i);
  });

  it('rolls all five tables back', () => {
    for (const table of [
      'chain_logs',
      'chain_transactions',
      'chain_blocks',
      'chain_indexer_contracts',
      'chain_indexer_state',
    ]) {
      expect(downSql).toMatch(new RegExp(`DROP\\s+TABLE\\s+IF\\s+EXISTS\\s+skynet\\.${table}`, 'i'));
    }
  });
});
