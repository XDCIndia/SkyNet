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
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..');

const SKIP_DIRS = new Set(['node_modules', '.next', '.git', '__tests__', 'coverage']);

// Tables read somewhere in the repo with no INSERT/UPDATE writer anywhere,
// as of this change. Not something this PR fixes — tracked as pre-existing,
// out-of-scope gaps (some may be operator-managed config tables rather than
// bugs; that hasn't been individually verified for each one here).
const KNOWN_PRE_EXISTING_GAPS = new Set([
  'alert_escalations',
  'chain_indexer_contracts',
  'consensus_health',
  'gap_blocks',
  'node_metrics_hourly',
  'qc_metrics',
  'validator_performance',
  'validator_slo_configs',
]);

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
    // something new gets a nudge to open an issue instead.
    expect(KNOWN_PRE_EXISTING_GAPS.size).toBe(8);
  });
});
