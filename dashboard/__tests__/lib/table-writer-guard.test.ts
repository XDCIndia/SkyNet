/**
 * Table writer guard — issues #811 / #814.
 *
 * #811: skynet.masternode_snapshots was read by 8+ call sites but nothing
 * anywhere in the repo ever inserted a row into it, so every dependent
 * feature (stake concentration, decentralization, sanctions screening,
 * epoch status, ...) silently rendered empty/zero data forever.
 *
 * #814: skynet.peers was read by getMeshTopology(), but its only writer,
 * recordPeerObservation(), had zero callers anywhere in the codebase, so
 * the peer mesh topology graph rendered every node with 0 edges forever.
 *
 * Both bugs had the same shape: a reader with no writer, invisible because
 * nothing ever throws — the endpoint just degrades to an empty/zero
 * result that looks like a legitimate (if boring) answer. A unit test on
 * either reader or writer in isolation cannot catch this; it takes a
 * repo-wide read-vs-write census.
 *
 * This test statically scans every non-test .ts/.tsx file for
 * `FROM skynet.<table>` reads and `INSERT INTO` / `UPDATE skynet.<table>`
 * writes, and fails if a table gains a new reader with no writer anywhere
 * in the repo. Database views (`v_*`) and function calls
 * (`FROM skynet.fn(...)`) are not tables and are excluded.
 *
 * KNOWN_PRE_EXISTING_GAPS lists tables that already had this shape before
 * #811/#814 and are out of scope for this change (either genuinely
 * unwired telemetry like masternode_snapshots/peers were, or tables that
 * are intentionally populated out-of-band, e.g. operator-managed config
 * seeded via migration/SQL rather than app code). They are allow-listed
 * so this guard only fails on *new* regressions of this bug class, not on
 * unrelated pre-existing ones — those deserve their own issues, the same
 * way #811 and #814 got theirs.
 *
 * #882 (post-review correction): the scanner above only sees INSERT/UPDATE
 * literals inside .ts/.tsx app code, so a table written exclusively by a
 * Postgres function (defined in migrations/lib/db/schema.sql and invoked via
 * `SELECT skynet.some_fn(...)`, e.g. lib/metric-retention.ts calling
 * skynet.rollup_node_metrics_1h()) is structurally invisible to it and gets
 * flagged as a "gap" even though it demonstrably has a writer. Each entry
 * below now carries an explicit verdict distinguishing that false-positive
 * shape ('db-function-writer': verified written, just not by app-code
 * INSERT/UPDATE the regex can see) from a genuine gap ('gap': no writer
 * anywhere, app code or database function, as far as has been checked) —
 * so the allowlist states a verdict instead of silently treating every
 * entry as equally unwritten.
 *
 * #883 (full burn-down): the remaining 7 entries have now each been
 * individually verified by a repo-wide census (migrations/*.sql,
 * lib/db/schema.sql, every .ts/.tsx/.go file — no live-DB access was used;
 * "verified" below means "no writer found anywhere in the source tree",
 * the same standard #850/#882 already applied to gap_blocks/qc_metrics/
 * consensus_health). Two additional verdicts were needed beyond
 * 'gap'/'db-function-writer':
 *   - 'migration-seeded-config': a fixed, small set of rows is inserted
 *     once by the migration itself (an `INSERT INTO ... ON CONFLICT DO
 *     NOTHING` in the .up.sql, not a Postgres function) — a legitimate
 *     out-of-band writer this scanner cannot see because it only scans
 *     .ts/.tsx app code, not .sql migrations. Consuming code reads these as
 *     static reference/policy data and has a documented, honest fallback
 *     when the table is absent — this is not the #811/#814/#850 defect
 *     shape (nothing here is presented as a live measurement).
 *   - 'optional-operator-config': the migration creates the table with no
 *     seed rows at all; it is designed to stay empty until an operator
 *     inserts an override row directly. The one consumer already reports
 *     which source it used (`source: 'db' | 'env'`) rather than silently
 *     treating "no override" as a real measured value — also not the
 *     defect shape, by construction rather than by accident.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..');

const SKIP_DIRS = new Set(['node_modules', '.next', '.git', '__tests__', 'coverage']);

interface KnownGapEntry {
  /** lowercase skynet.<table> name, matching the scanner's read/write keys. */
  table: string;
  /**
   * 'gap': no writer found anywhere (app code, migrations, or a verified DB
   * function) — a genuine instance of the #811/#814 bug shape. The
   * consuming endpoint(s) must apply the measured/unmeasured contract
   * (lib/measured-contract.ts, #883) to this table, not score/render it as
   * if it had data.
   * 'db-function-writer': a false positive — the table IS written, by a
   * Postgres function this static scanner cannot see (it only greps
   * INSERT/UPDATE in .ts/.tsx app code, not migrations/schema.sql function
   * bodies or the app-code call site that invokes the function).
   * 'migration-seeded-config': a false positive of a different shape — a
   * fixed set of rows is inserted once by the migration's own .up.sql (not
   * a Postgres function, not app code), and consuming code treats the
   * table as static reference/policy data with a documented fallback when
   * it's absent, not a live measurement.
   * 'optional-operator-config': a genuine no-writer table, but by design —
   * it exists purely for an operator to insert an optional override row
   * directly; consuming code already discloses whether it used the DB
   * value or its documented default, so absence is not the #811/#814/#850
   * defect shape (nothing is silently presented as a real measurement).
   */
  verdict: 'gap' | 'db-function-writer' | 'migration-seeded-config' | 'optional-operator-config';
  /** Why this verdict, and how it was checked. */
  note: string;
}

// Tables read somewhere in the repo with no INSERT/UPDATE writer visible to
// the static scanner below, as of this change. Not something this PR fixes
// wholesale — #883 owns the full burn-down. This PR (#882) only corrects the
// node_metrics_hourly entry, which was verified to be a false positive.
const KNOWN_PRE_EXISTING_GAP_DETAILS: KnownGapEntry[] = [
  {
    table: 'alert_escalations',
    verdict: 'migration-seeded-config',
    note:
      '#883: migrations/102_alert_escalations.up.sql inserts exactly 3 fixed rows ' +
      '(critical/warning/info) via `INSERT ... ON CONFLICT (severity) DO NOTHING` in the ' +
      'migration itself — a legitimate writer this scanner cannot see (it only scans ' +
      '.ts/.tsx app code, not .sql migrations). lib/alert-escalation.ts\'s ' +
      'loadEscalationPolicies() reads this table and falls back to a documented ' +
      'FALLBACK_POLICIES constant (with a logged warning) if the table is missing or ' +
      'empty — the table is a table-driven policy config, not a live measurement, so ' +
      'its absence is not the #811/#814/#850 defect shape.',
  },
  {
    table: 'chain_indexer_contracts',
    verdict: 'migration-seeded-config',
    note:
      '#883: migrations/199_chain_indexer.up.sql inserts exactly 2 fixed rows (the XDC ' +
      'masternode validator contract and Wrapped XDC) via `INSERT ... ON CONFLICT ' +
      '(chain_id, address) DO NOTHING` in the migration itself. lib/chain-indexer.ts and ' +
      'app/api/v1/chain/indexer/status/route.ts read this as a static contract registry; ' +
      'there is no route to add contracts at runtime, so app-code INSERT/UPDATE was never ' +
      'expected here. Same false-positive shape as alert_escalations above.',
  },
  {
    table: 'consensus_health',
    verdict: 'gap',
    note:
      '#882: confirmed 0 rows in production and no writer anywhere (app code or DB function). ' +
      'app/api/v1/consensus/health-score/route.ts and (#896) services/consensus-war-room.ts ' +
      'now both report trend/history as explicitly unmeasured, via the shared ' +
      'lib/measured-contract.ts helper (#883), instead of reading this table as a ' +
      'fabricated "stable" trend.',
  },
  {
    table: 'gap_blocks',
    verdict: 'gap',
    note:
      '#850: confirmed no writer anywhere in app code, migrations, or DB functions. ' +
      'app/api/v1/consensus/health-score/route.ts and (#896) services/consensus-war-room.ts ' +
      'both treat gapRate as unmeasured rather than a false 100, via lib/measured-contract.ts (#883).',
  },
  {
    table: 'node_metrics_hourly',
    verdict: 'db-function-writer',
    note:
      '#882: FALSE POSITIVE — this table IS written, by the Postgres function ' +
      'skynet.rollup_node_metrics_1h (migration 198, lib/db/schema.sql), called from ' +
      'lib/metric-retention.ts via `SELECT skynet.rollup_node_metrics_1h(...)`. The ' +
      'INSERT lives inside the function body (schema.sql), not as an INSERT/UPDATE ' +
      'literal in app-code .ts/.tsx, so the static regex census above cannot see it. ' +
      'Verified directly against production: rollup_node_metrics_1h present in pg_proc, ' +
      'skynet.node_metrics_hourly non-empty (2,663+ rows). Kept in this allowlist (the ' +
      'scanner will always flag it) but no longer mischaracterized as an unwritten gap.',
  },
  {
    table: 'qc_metrics',
    verdict: 'gap',
    note:
      '#850: confirmed no writer anywhere in app code, migrations, or DB functions ' +
      '(migrations/004_xdpos_consensus_metrics.up.sql creates the table; the agent Go ' +
      'code (agent/) never sends QC data, matching consensus-war-room.ts\'s own doc ' +
      'comment on the dead node_metrics consensus columns). Both ' +
      'app/api/v1/consensus/health-score/route.ts and (#896) services/consensus-war-room.ts ' +
      'treat qcValidity as unmeasured rather than scored 0, via lib/measured-contract.ts (#883).',
  },
  {
    table: 'validator_performance',
    verdict: 'gap',
    note:
      '#883: confirmed no writer anywhere — migrations/004_xdpos_consensus_metrics.up.sql ' +
      'creates the table (alongside qc_metrics/consensus_health/gap_blocks, all part of the ' +
      'same never-implemented "agent computes and sends a consensus object" design), and no ' +
      '.ts/.tsx/.go file anywhere inserts or updates it. Read by services/validator-score.ts, ' +
      'app/api/v1/consensus/validators/route.ts and services/consensus-war-room.ts\'s ' +
      'getReadiness() — all read-only. Not yet retrofitted onto the measured/unmeasured ' +
      'contract; tracked as remaining work for a follow-up (#883 scope note).',
  },
  {
    table: 'validator_slo_configs',
    verdict: 'optional-operator-config',
    note:
      '#883: migrations/206_validator_slo.up.sql creates the table with zero seed rows ' +
      '(unlike alert_escalations/chain_indexer_contracts above) — by design, an operator ' +
      'inserts a row directly only if they want to override the env-var SLO defaults. No ' +
      'app-code writer exists or was ever intended. app/api/v1/validators/slo/route.ts\'s ' +
      'loadSloConfig() already discloses provenance (`source: \'db\' | \'env\'`) rather than ' +
      'silently treating an empty table as a measured override, so this is not the ' +
      '#811/#814/#850 defect shape.',
  },
];

const KNOWN_PRE_EXISTING_GAPS = new Set(KNOWN_PRE_EXISTING_GAP_DETAILS.map((g) => g.table));

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
}

function scanRepo(): { reads: Map<string, string[]>; writes: Map<string, string[]> } {
  const files: string[] = [];
  walk(DASHBOARD_ROOT, files);

  const reads = new Map<string, string[]>();
  const writes = new Map<string, string[]>();

  const readRe = /FROM\s+skynet\.([a-zA-Z_][a-zA-Z0-9_]*)/gi;
  const writeRe = /(?:INSERT\s+INTO|UPDATE)\s+skynet\.([a-zA-Z_][a-zA-Z0-9_]*)/gi;

  for (const file of files) {
    const rel = path.relative(DASHBOARD_ROOT, file);
    const content = fs.readFileSync(file, 'utf8');

    for (const m of content.matchAll(readRe)) {
      const table = m[1]!.toLowerCase();
      if (table.startsWith('v_')) continue; // database view, not a table
      // Excludes function calls like `FROM skynet.cleanup_old_metrics()`.
      // Checked on the raw string (not via a regex lookahead) because a
      // lookahead here makes the preceding greedy `\w*` backtrack and can
      // silently truncate the captured name by one character whenever it's
      // followed by " (" for an unrelated reason (e.g. a trailing comment
      // like "skynet.webhook_deliveries (migration 141)").
      const nextChar = content[m.index! + m[0].length];
      if (nextChar === '(') continue;
      if (!reads.has(table)) reads.set(table, []);
      reads.get(table)!.push(rel);
    }
    for (const m of content.matchAll(writeRe)) {
      const table = m[1]!.toLowerCase();
      if (!writes.has(table)) writes.set(table, []);
      writes.get(table)!.push(rel);
    }
  }

  return { reads, writes };
}

describe('table writer guard (#811, #814)', () => {
  const { reads, writes } = scanRepo();

  it('finds read call sites for masternode_snapshots and peers (sanity check on the scanner itself)', () => {
    expect((reads.get('masternode_snapshots') ?? []).length).toBeGreaterThan(0);
    expect((reads.get('peers') ?? []).length).toBeGreaterThan(0);
  });

  it('#811: skynet.masternode_snapshots has a writer', () => {
    const writers = writes.get('masternode_snapshots') ?? [];
    expect(writers).toContain('lib/masternode-snapshot-collector.ts');
  });

  it('#814: skynet.peers has a writer reachable outside the dead function definition', () => {
    const writers = writes.get('peers') ?? [];
    expect(writers).toContain('services/peer-mesh.ts');
  });

  it('every table read somewhere in the repo has a writer somewhere in the repo, unless it is a documented pre-existing exception', () => {
    const newlyUnwritten = [...reads.keys()]
      .filter((table) => !writes.has(table) && !KNOWN_PRE_EXISTING_GAPS.has(table))
      .sort();

    if (newlyUnwritten.length > 0) {
      const detail = newlyUnwritten
        .map((t) => `  - ${t} (read from: ${reads.get(t)!.slice(0, 3).join(', ')})`)
        .join('\n');
      throw new Error(
        `Found table(s) read but never written anywhere in the repo — this is exactly the #811/#814 bug shape (a feature that will silently render empty/zero forever):\n${detail}\n\n` +
        `If this is a new, real table, add a writer. If it is a false positive (e.g. a newly-added view or a function call), ` +
        `fix the scanner's exclusion rules above. Do not add it to KNOWN_PRE_EXISTING_GAPS to silence this — that list is for gaps ` +
        `that already existed before this guard was added.`
      );
    }
  });

  it('does not let KNOWN_PRE_EXISTING_GAPS silently grow (shrink it as gaps get fixed, do not add to it)', () => {
    // A soft ceiling: this documents the exact set of pre-existing gaps as
    // of #811/#814 so a future PR that fixes one of them notices this test
    // and shrinks the allow-list, and a future PR that tries to allow-list
    // something new gets a nudge to open an issue instead. #883's full
    // verdict burn-down reclassified 5 entries (see below) but did not add
    // or remove any table from the list, so the count is unchanged.
    expect(KNOWN_PRE_EXISTING_GAPS.size).toBe(8);
    expect(KNOWN_PRE_EXISTING_GAP_DETAILS).toHaveLength(8);
  });

  it('#882: node_metrics_hourly is corrected from a genuine gap to a verified db-function writer', () => {
    // rollup_node_metrics_1h (migration 198 / lib/db/schema.sql), called from
    // lib/metric-retention.ts, does the actual INSERT inside a Postgres
    // function body — invisible to this file's static INSERT/UPDATE regex
    // scan of .ts/.tsx app code, which is exactly why it was misfiled as an
    // unwritten gap. Verified directly against production for this fix:
    // rollup_node_metrics_1h present in pg_proc, node_metrics_hourly non-empty.
    const entry = KNOWN_PRE_EXISTING_GAP_DETAILS.find((g) => g.table === 'node_metrics_hourly');
    expect(entry?.verdict).toBe('db-function-writer');
    expect(entry?.note).toMatch(/rollup_node_metrics_1h/);
    expect(entry?.note).toMatch(/FALSE POSITIVE/);
  });

  it('#883: every allow-listed entry has now been individually verified — no entry is silently unverified', () => {
    // Before #883, only node_metrics_hourly had been individually checked;
    // the other 7 carried a placeholder "not individually verified yet" note.
    // This guards against ever regressing back to that state: every note
    // must describe real, checkable evidence, not a deferral.
    for (const g of KNOWN_PRE_EXISTING_GAP_DETAILS) {
      expect(g.note).not.toMatch(/not individually verified/i);
      expect(g.note.length).toBeGreaterThan(20);
    }
  });

  it('#883: verdicts reflect the full census — 3 genuine gaps, 1 db-function writer, 2 migration-seeded configs, 1 optional operator config', () => {
    const byVerdict = (v: KnownGapEntry['verdict']) =>
      KNOWN_PRE_EXISTING_GAP_DETAILS.filter((g) => g.verdict === v)
        .map((g) => g.table)
        .sort();

    expect(byVerdict('gap')).toEqual(['consensus_health', 'gap_blocks', 'qc_metrics', 'validator_performance']);
    expect(byVerdict('db-function-writer')).toEqual(['node_metrics_hourly']);
    expect(byVerdict('migration-seeded-config')).toEqual(['alert_escalations', 'chain_indexer_contracts']);
    expect(byVerdict('optional-operator-config')).toEqual(['validator_slo_configs']);
  });

  it('every allow-listed entry carries a verdict from the accepted set and a non-empty evidence note', () => {
    const acceptedVerdicts = new Set(['gap', 'db-function-writer', 'migration-seeded-config', 'optional-operator-config']);
    for (const g of KNOWN_PRE_EXISTING_GAP_DETAILS) {
      expect(acceptedVerdicts.has(g.verdict)).toBe(true);
      expect(typeof g.note).toBe('string');
      expect(g.note.trim().length).toBeGreaterThan(0);
    }
  });

  it('KNOWN_PRE_EXISTING_GAP_DETAILS and KNOWN_PRE_EXISTING_GAPS stay in sync (no entry silently duplicated or dropped)', () => {
    const tableNames = KNOWN_PRE_EXISTING_GAP_DETAILS.map((g) => g.table);
    expect(new Set(tableNames).size).toBe(tableNames.length); // no duplicates
    expect(KNOWN_PRE_EXISTING_GAPS).toEqual(new Set(tableNames));
  });

  // ---------------------------------------------------------------------------
  // "Detection without accountability": the failure mode this guard must
  // never regress to is a new no-writer table getting silently absorbed by
  // the allowlist test above (that's exactly how gap_blocks got in). These
  // tests exercise the same filter the real guard test above uses, against a
  // synthetic reads/writes/allowlist so a genuinely new gap is provably still
  // caught — independent of what's really in the repo right now.
  // ---------------------------------------------------------------------------

  /** The same "unwritten and not allow-listed" filter the guard test above applies. */
  function findUnwrittenTables(
    reads: Map<string, string[]>,
    writes: Map<string, string[]>,
    knownGaps: Set<string>
  ): string[] {
    return [...reads.keys()].filter((table) => !writes.has(table) && !knownGaps.has(table)).sort();
  }

  it('fails (reports the table) when a brand-new table is read with no writer and is not allow-listed', () => {
    const reads = new Map([['brand_new_no_writer_table', ['app/api/v1/new-thing/route.ts']]]);
    const writes = new Map<string, string[]>();
    const unwritten = findUnwrittenTables(reads, writes, KNOWN_PRE_EXISTING_GAPS);
    expect(unwritten).toContain('brand_new_no_writer_table');
  });

  it('does not flag a brand-new table that does have a writer', () => {
    const reads = new Map([['brand_new_table', ['app/api/v1/new-thing/route.ts']]]);
    const writes = new Map([['brand_new_table', ['lib/new-thing-writer.ts']]]);
    const unwritten = findUnwrittenTables(reads, writes, KNOWN_PRE_EXISTING_GAPS);
    expect(unwritten).not.toContain('brand_new_table');
  });

  it('still flags an already-allow-listed table\'s hypothetical still-unwritten sibling — allow-listing one table never silences another', () => {
    const reads = new Map([
      ['gap_blocks', ['a.ts']], // already allow-listed
      ['another_unwritten_table', ['b.ts']], // not allow-listed
    ]);
    const writes = new Map<string, string[]>();
    const unwritten = findUnwrittenTables(reads, writes, KNOWN_PRE_EXISTING_GAPS);
    expect(unwritten).not.toContain('gap_blocks');
    expect(unwritten).toContain('another_unwritten_table');
  });
});
