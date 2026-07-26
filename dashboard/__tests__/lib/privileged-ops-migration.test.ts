/**
 * Static guard for issue #745 — migration 146 creates the
 * skynet.privileged_op_watches storage the PrivilegedOpsPoller and the
 * /api/v1/privileged-watches route rely on: the op_type CHECK, the
 * param_update topic requirement, the expression-based dedup index, the
 * pre-seeded XDC core-contract watchlist, plus a paired rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '146_privileged_op_watches.up.sql'), 'utf-8');
const downSql = fs.readFileSync(path.join(MIGRATIONS_DIR, '146_privileged_op_watches.down.sql'), 'utf-8');

describe('migration 146 — privileged_op_watches table (#745)', () => {
  it('creates skynet.privileged_op_watches', () => {
    expect(upSql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+skynet\.privileged_op_watches\b/i
    );
  });

  it('provides every column the poller and API read/write', () => {
    const requiredColumns = [
      'address',
      'op_type',
      'topic0',
      'event_signature',
      'label',
      'chain_id',
      'severity',
      'is_active',
      'last_checked_block',
      'last_match_at',
      'last_error',
      'consecutive_failures',
    ];
    for (const column of requiredColumns) {
      expect(upSql, `missing column ${column}`).toContain(column);
    }
  });

  it('restricts op_type to the five privileged-operation classes', () => {
    for (const opType of [
      'proxy_upgrade',
      'owner_change',
      'admin_change',
      'signer_change',
      'param_update',
    ]) {
      expect(upSql, `missing op_type ${opType}`).toContain(`'${opType}'`);
    }
  });

  it('requires a custom topic for param_update watches', () => {
    expect(upSql).toMatch(/op_type\s*<>\s*'param_update'\s+OR\s+topic0\s+IS\s+NOT\s+NULL/i);
  });

  it('adds the (chain, address, op_type, topic) dedup index behind ON CONFLICT', () => {
    expect(upSql).toMatch(
      /UNIQUE\s+INDEX[\s\S]*\(chain_id\s*,\s*lower\(address\)\s*,\s*op_type\s*,\s*COALESCE\(lower\(topic0\)\s*,\s*''\)\)/i
    );
  });

  it('pre-seeds the XDC validator contract watchlist idempotently', () => {
    expect(upSql).toContain('0x0000000000000000000000000000000000000088');
    expect(upSql).toContain('XDCValidator');
    expect(upSql).toMatch(/ON\s+CONFLICT\s+DO\s+NOTHING/i);
  });

  it('ships a paired down migration that drops the table', () => {
    expect(downSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\s+skynet\.privileged_op_watches/i);
  });
});
