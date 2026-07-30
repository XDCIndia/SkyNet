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
 * entry as equally unwritten. Only node_metrics_hourly has been individually
 * verified so far (rollup_node_metrics_1h confirmed present in pg_proc,
 * skynet.node_metrics_hourly confirmed non-empty in production); the rest
 * remain 'gap' pending the full burn-down tracked in #883 — do not
 * reclassify them without the same kind of verification.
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
   * 'gap': no writer found anywhere (app code or verified DB function) —
   * a genuine instance of the #811/#814 bug shape, tracked for burn-down
   * in #883.
   * 'db-function-writer': a false positive — the table IS written, by a
   * Postgres function this static scanner cannot see (it only greps
   * INSERT/UPDATE in .ts/.tsx app code, not migrations/schema.sql function
   * bodies or the app-code call site that invokes the function).
   */
  verdict: 'gap' | 'db-function-writer';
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
    verdict: 'gap',
    note: 'Not individually verified yet — treat as a genuine gap pending #883.',
  },
  {
    table: 'chain_indexer_contracts',
    verdict: 'gap',
    note: 'Not individually verified yet — treat as a genuine gap pending #883.',
  },
  {
    table: 'consensus_health',
    verdict: 'gap',
    note:
      '#882: confirmed 0 rows in production and no writer anywhere (app code or DB function). ' +
      'app/api/v1/consensus/health-score/route.ts now reports trend/history as explicitly ' +
      'unmeasured instead of reading this table as a fabricated "stable" trend.',
  },
  {
    table: 'gap_blocks',
    verdict: 'gap',
    note: '#850: confirmed no writer anywhere; health-score route treats gapRate as unmeasured rather than a false 100.',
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
    note: '#850: confirmed no writer anywhere; health-score route treats qcValidity as unmeasured rather than scored 0.',
  },
  {
    table: 'validator_performance',
    verdict: 'gap',
    note: 'Not individually verified yet — treat as a genuine gap pending #883.',
  },
  {
    table: 'validator_slo_configs',
    verdict: 'gap',
    note: 'Not individually verified yet — treat as a genuine gap pending #883.',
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
    // something new gets a nudge to open an issue instead. #882 only
    // corrected node_metrics_hourly's verdict/note — it did not add or
    // remove an entry, so the count is unchanged.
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

  it('every other allow-listed entry is still an unverified/genuine gap, not silently reclassified', () => {
    // Only node_metrics_hourly has been individually verified so far (#882).
    // This guards against a future edit quietly upgrading another entry's
    // verdict without doing the same kind of verification #883 requires.
    const stillGaps = KNOWN_PRE_EXISTING_GAP_DETAILS.filter((g) => g.table !== 'node_metrics_hourly');
    for (const g of stillGaps) {
      expect(g.verdict).toBe('gap');
    }
  });

  it('KNOWN_PRE_EXISTING_GAP_DETAILS and KNOWN_PRE_EXISTING_GAPS stay in sync (no entry silently duplicated or dropped)', () => {
    const tableNames = KNOWN_PRE_EXISTING_GAP_DETAILS.map((g) => g.table);
    expect(new Set(tableNames).size).toBe(tableNames.length); // no duplicates
    expect(KNOWN_PRE_EXISTING_GAPS).toEqual(new Set(tableNames));
  });
});
