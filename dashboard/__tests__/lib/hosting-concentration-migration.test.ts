/**
 * Static guard for migration 157 — node ASN / hosting-provider enrichment
 * columns (issue #644).
 *
 * The geo-enrich worker (lib/geo-enrich.ts) writes asn / asn_name /
 * hosting_provider on skynet.nodes and /api/v1/network/concentration reads
 * them back for the per-ASN / per-provider concentration analytics; this
 * test verifies the migration adds exactly those columns and ships a paired
 * rollback.
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const upSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '157_node_asn_enrichment.up.sql'),
  'utf-8'
);
const downSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '157_node_asn_enrichment.down.sql'),
  'utf-8'
);

describe('migration 157 — node ASN enrichment columns (#644)', () => {
  it('adds the asn, asn_name and hosting_provider columns to skynet.nodes', () => {
    expect(upSql).toMatch(/ALTER\s+TABLE\s+skynet\.nodes\b/i);
    for (const column of ['asn', 'asn_name', 'hosting_provider']) {
      expect(upSql, `missing column ${column}`).toMatch(
        new RegExp(`ADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+${column}\\b`, 'i'),
      );
    }
  });

  it('indexes hosting_provider for concentration group-bys', () => {
    expect(upSql).toMatch(
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+\S+\s+ON\s+skynet\.nodes\s*\(\s*hosting_provider\s*\)/i,
    );
  });

  it('ships a paired down migration that drops the columns', () => {
    expect(downSql).toMatch(/ALTER\s+TABLE\s+skynet\.nodes\b/i);
    for (const column of ['asn', 'asn_name', 'hosting_provider']) {
      expect(downSql, `missing drop for ${column}`).toMatch(
        new RegExp(`DROP\\s+COLUMN\\s+IF\\s+EXISTS\\s+${column}\\b`, 'i'),
      );
    }
  });
});
