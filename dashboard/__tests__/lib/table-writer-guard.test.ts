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
 * #883 (full burn-down): all 8 entries have now been individually verified —
 * a repo-wide census (migrations/*.sql, lib/db/schema.sql, every .ts/.tsx/.go
 * file) AND a production read-only row count / freshness check for each
 * table (never a write; see the PR body for the exact counts). Two verdicts
 * beyond plain 'gap' were already in use before this pass:
 *   - 'db-function-writer': written by a Postgres function this scanner
 *     cannot see in .ts/.tsx app code (e.g. skynet.rollup_node_metrics_1h).
 *   - 'optional-operator-config': the migration creates the table with no
 *     seed rows at all; it is designed to stay empty until an operator
 *     inserts an override row directly. The one consumer already reports
 *     which source it used (`source: 'db' | 'env'`) rather than silently
 *     treating "no override" as a real measured value — not the #811/#814/
 *     #850 defect shape, by construction rather than by accident.
 *
 * This pass adds a third resolution, not a verdict but a scanner fix: three
 * entries (node_metrics_hourly, alert_escalations, chain_indexer_contracts)
 * turned out to have a writer that is a plain, literal `INSERT INTO
 * skynet.<table>` — just sitting in a .sql migration file or inside a
 * function body in lib/db/schema.sql, which the old scanner never read (it
 * only walked .ts/.tsx). Rather than leaving these three permanently
 * allow-listed as documented false positives, scanRepo() above now also
 * walks migrations/*.sql and lib/db/schema.sql for the same INSERT/UPDATE
 * literal. That closes the blind spot for real: the scanner now correctly
 * reports these three as written, so they no longer need (or get) an
 * allowlist entry at all — verified below by asserting `writes.has(...)`
 * directly (see "the .sql census correctly resolves..." test).
 *
 * The remaining 5 entries are genuine gaps/by-design-empty tables with no
 * writer anywhere, in app code, migrations, or a DB function, confirmed
 * empty in production as of this pass. Four of them (consensus_health,
 * gap_blocks, qc_metrics, validator_performance) back live, user-facing
 * scored endpoints (health-score, war-room, validator scorecards) that
 * cannot be deleted and cannot be trivially wired (each needs a
 * never-implemented agent-side data collector) — those endpoints already
 * apply the #850/#882/#883 measured/unmeasured contract to these specific
 * fields (score: null / available: false / an explicit unmeasuredReason)
 * instead of fabricating a 0/100/'stable' value, but a full API-wide
 * retrofit onto the shared lib/measured-contract.ts helper for *every*
 * score/health/analytics endpoint is #883 work item 1 and is intentionally
 * not done here. The fifth (validator_slo_configs) is empty by design,
 * unchanged from before this pass.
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
    table: 'consensus_health',
    verdict: 'gap',
    note:
      '#883: CONFIRMED GENUINE GAP. Repo-wide census (migrations/*.sql, lib/db/schema.sql, ' +
      'every .ts/.tsx/.go file) finds no writer anywhere — migrations/127_consensus_scoring_tables.up.sql ' +
      'and 218_war_room_indexes.up.sql only add unrelated tables/indexes; the one other hit for ' +
      '"consensus_health" (migrations/186_replication_sinks.up.sql) is an unrelated dataset-name ' +
      'string in a replication-sink config table, not a write to this table. Production (checked ' +
      'read-only): 0 rows. Readers app/api/v1/consensus/health-score/route.ts and ' +
      'services/consensus-war-room.ts (#882/#896) already report trend/history as explicitly ' +
      'unmeasured via lib/measured-contract.ts instead of a fabricated "stable" trend — both are ' +
      'live user-facing endpoints (cannot delete) and wiring a real writer needs a ' +
      'never-implemented agent-side consensus snapshot (not a small fix), so this stays a ' +
      'documented, mitigated gap. Full API-wide contract retrofit is #883 work item 1 (out of scope here).',
  },
  {
    table: 'gap_blocks',
    verdict: 'gap',
    note:
      '#850/#883: CONFIRMED GENUINE GAP. No writer anywhere in app code, migrations (only ' +
      'migrations/004_xdpos_consensus_metrics.up.sql creates the table; 218_war_room_indexes.up.sql ' +
      'only indexes it), or DB functions. Production (checked read-only): 0 rows. ' +
      'app/api/v1/consensus/health-score/route.ts and services/consensus-war-room.ts\'s ' +
      'getGapState() both already treat gapRate/gap counts as unmeasured rather than a false 100, ' +
      'via lib/measured-contract.ts (#883). Live scored endpoints; wiring a real writer needs the ' +
      'never-implemented agent-side gap detector. Documented, mitigated gap; full contract retrofit ' +
      'is work item 1.',
  },
  {
    table: 'qc_metrics',
    verdict: 'gap',
    note:
      '#850/#883: CONFIRMED GENUINE GAP. No writer anywhere in app code, migrations ' +
      '(migrations/004_xdpos_consensus_metrics.up.sql creates the table; 218_war_room_indexes.up.sql ' +
      'only indexes it), or DB functions — the agent Go code (agent/) never sends QC data. ' +
      'Production (checked read-only): 0 rows. Both app/api/v1/consensus/health-score/route.ts and ' +
      'services/consensus-war-room.ts\'s getQcState() treat qcValidity/QC availability as unmeasured ' +
      'rather than scored 0, via lib/measured-contract.ts (#883). Live scored endpoints; documented, ' +
      'mitigated gap; full contract retrofit is work item 1.',
  },
  {
    table: 'validator_performance',
    verdict: 'gap',
    note:
      '#883: CONFIRMED GENUINE GAP. migrations/004_xdpos_consensus_metrics.up.sql creates the table ' +
      '(alongside qc_metrics/consensus_health/gap_blocks, all part of the same never-implemented ' +
      '"agent computes and sends a consensus object" design; 218_war_room_indexes.up.sql only ' +
      'indexes it); no .ts/.tsx/.go file anywhere inserts or updates it. Production (checked ' +
      'read-only): 0 rows. Readers already disclose this rather than fabricating a score: ' +
      'services/validator-score.ts\'s getPerformanceBreakdown() returns `available: false` with an ' +
      'explicit unmeasuredReason (via lib/measured-contract.ts\'s combineComponents), ' +
      'app/api/v1/consensus/validators/route.ts sets a matching unmeasuredReason, and ' +
      'services/consensus-war-room.ts\'s getReadiness()/dataAvailability.validatorPerformance drives ' +
      'an "awaiting collector" banner instead of silently rendering an empty leaderboard. Live ' +
      'scorecard/war-room pages (cannot delete); documented, mitigated gap; full contract retrofit ' +
      'onto the shared helper for every endpoint is work item 1.',
  },
  {
    table: 'validator_slo_configs',
    verdict: 'optional-operator-config',
    note:
      '#883: migrations/206_validator_slo.up.sql creates the table with zero seed rows — by ' +
      'design, an operator inserts a row directly only if they want to override the env-var SLO ' +
      'defaults. No app-code, migration, or DB-function writer exists or was ever intended ' +
      '(confirmed via the same repo-wide census as the gap entries above). Production (checked ' +
      'read-only): 0 rows, consistent with no operator override having been configured yet — not ' +
      'evidence of a bug. app/api/v1/validators/slo/route.ts\'s loadSloConfig() already discloses ' +
      'provenance (`source: \'db\' | \'env\'`) rather than silently treating an empty table as a ' +
      'measured override, so this is not the #811/#814/#850 defect shape.',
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

// #883 (guard upgrade, work item 3): a table written exclusively by a
// migration's own .up.sql (a fixed seed INSERT) or a Postgres function body
// (defined in migrations/*.sql or lib/db/schema.sql) is *not* actually
// invisible to a static census — the previous version of this scanner just
// never looked at .sql files, only .ts/.tsx app code. Walking migrations/
// and lib/db/schema.sql for the same INSERT INTO / UPDATE literal closes
// that blind spot for real, instead of permanently allow-listing tables that
// do, in fact, have a discoverable writer. This only ever *adds* entries to
// `writes` (on top of the .ts/.tsx census below), so it can only shrink the
// allowlist, never require growing it.
function walkSqlFiles(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSqlFiles(full, out);
    } else if (/\.sql$/.test(entry.name)) {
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

  // Writer-only census over .sql sources: migrations/*.sql (both up and down
  // files — harmless for down files, they only ever DROP) and the dumped
  // lib/db/schema.sql (which also carries full CREATE FUNCTION bodies, e.g.
  // skynet.rollup_node_metrics_1h's INSERT INTO skynet.node_metrics_hourly).
  // Deliberately scoped to these two known-authoritative locations rather
  // than every *.sql in the tree (e.g. one-off root-level scratch scripts
  // are not schema sources and would just add noise).
  const sqlFiles: string[] = [];
  const migrationsDir = path.join(DASHBOARD_ROOT, 'migrations');
  if (fs.existsSync(migrationsDir)) walkSqlFiles(migrationsDir, sqlFiles);
  const schemaSql = path.join(DASHBOARD_ROOT, 'lib', 'db', 'schema.sql');
  if (fs.existsSync(schemaSql)) sqlFiles.push(schemaSql);

  for (const file of sqlFiles) {
    const rel = path.relative(DASHBOARD_ROOT, file);
    const content = fs.readFileSync(file, 'utf8');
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
    // A soft ceiling: this documents the exact set of pre-existing gaps so a
    // future PR that fixes one of them notices this test and shrinks the
    // allow-list, and a future PR that tries to allow-list something new
    // gets a nudge to open an issue instead. #883's full burn-down verified
    // all 8 original entries and, by teaching the census to also read .sql
    // migrations/schema (see scanRepo() above), found real, literal writers
    // for 3 of them (node_metrics_hourly, alert_escalations,
    // chain_indexer_contracts) — those are no longer allow-listed at all,
    // shrinking this list from 8 to 5.
    expect(KNOWN_PRE_EXISTING_GAPS.size).toBe(5);
    expect(KNOWN_PRE_EXISTING_GAP_DETAILS).toHaveLength(5);
  });

  it('#883: the .sql census correctly resolves node_metrics_hourly, alert_escalations and chain_indexer_contracts as written, so they need no allowlist entry', () => {
    // These three are no longer in KNOWN_PRE_EXISTING_GAP_DETAILS at all —
    // this asserts *why* that is safe: the writer census (now including
    // migrations/*.sql and lib/db/schema.sql) genuinely finds a writer for
    // each, so the "every read has a writer" test above passes for them on
    // its own merits, without needing the allowlist as a crutch.
    expect(writes.get('node_metrics_hourly') ?? []).toContain('lib/db/schema.sql');
    expect((writes.get('alert_escalations') ?? []).some((f) => f.includes('102_alert_escalations'))).toBe(true);
    expect((writes.get('chain_indexer_contracts') ?? []).some((f) => f.includes('199_chain_indexer'))).toBe(true);
    // And none of the three remain allow-listed.
    expect(KNOWN_PRE_EXISTING_GAPS.has('node_metrics_hourly')).toBe(false);
    expect(KNOWN_PRE_EXISTING_GAPS.has('alert_escalations')).toBe(false);
    expect(KNOWN_PRE_EXISTING_GAPS.has('chain_indexer_contracts')).toBe(false);
  });

  it('#883: every allow-listed entry has now been individually verified — no entry is silently unverified', () => {
    // This guards against ever regressing back to a placeholder
    // "not individually verified yet" note: every note must describe real,
    // checkable evidence.
    for (const g of KNOWN_PRE_EXISTING_GAP_DETAILS) {
      expect(g.note).not.toMatch(/not individually verified/i);
      expect(g.note.length).toBeGreaterThan(20);
    }
  });

  it('#883: verdicts reflect the full census — 4 genuine gaps, 1 optional operator config', () => {
    const byVerdict = (v: KnownGapEntry['verdict']) =>
      KNOWN_PRE_EXISTING_GAP_DETAILS.filter((g) => g.verdict === v)
        .map((g) => g.table)
        .sort();

    expect(byVerdict('gap')).toEqual(['consensus_health', 'gap_blocks', 'qc_metrics', 'validator_performance']);
    expect(byVerdict('db-function-writer')).toEqual([]);
    expect(byVerdict('migration-seeded-config')).toEqual([]);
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
