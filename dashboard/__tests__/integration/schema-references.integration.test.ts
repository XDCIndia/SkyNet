/**
 * #1042 — every `skynet.<table>` referenced in app code must exist in the
 * schema that `migrations/` actually produces.
 *
 * Six tables were being queried by live route handlers while absent from the
 * database: `alert_rule_channels`, `bootnodes`, `compliance_log`,
 * `node_actions`, `node_errors`, `peer_injection_log`. For at least two the
 * cause was that their DDL lives under `lib/db/` while the migration runner
 * only scans `migrations/` — so they were written, reviewed, and never created.
 *
 * All six were decided CREATE (migrations 228–233), not delete-the-reader —
 * every one turned out to have a genuine, reachable writer once traced past
 * the route layer (see each migration file's header for the reader/writer
 * evidence; `compliance_log` in particular overturns this file's earlier
 * "no route found, likely dead" note — its writer is reached indirectly via
 * `services/compliance-log.ts#logAction`, called from the oncall/SLA routes
 * that back `app/oncall/page.tsx` and `app/sla/page.tsx`). `TOLERATED` is
 * therefore empty again; kept (rather than deleted) so a future regression
 * has somewhere to land under the same shrink-only convention.
 *
 * `/api/v1/network/bootnodes` returned HTTP 500 on every request as a result,
 * unauthenticated, for as long as that was true. Nothing caught it because
 * unit tests mock `query()`: a mock has no schema, so it cannot fail this way
 * by construction. That is the same reasoning #884's audit-log test records
 * for #812 — identical defect class, three years of the same lesson.
 *
 * This closes the class rather than one table at a time. It runs against the
 * disposable database from setup/global-setup.ts, which is migrated from zero
 * by `migrations/` alone — so a table defined only in `lib/db/` is absent here
 * exactly as it is in production, and this test fails.
 *
 * Deliberately a census of *references*, not a hand-maintained list: a list
 * would need updating by the same person who forgot the migration.
 */

import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest';
import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';

const DASHBOARD = path.resolve(__dirname, '../..');

/** Directories whose SQL runs against the live schema at request time. */
const SCANNED = ['app', 'lib', 'services'];

/**
 * All six of the #1042 relations now have a migration (228–233) — see each
 * file's header comment for the per-table reader/writer evidence backing a
 * CREATE verdict. `TOLERATED` is empty again; left in place (rather than
 * deleted) as the landing spot for a future tolerated gap, so this stays the
 * one convention the suite uses (mirrors `KNOWN_PRE_EXISTING_GAPS` in
 * __tests__/lib/table-writer-guard.test.ts).
 *
 * Shrink-only, and self-cleaning: a test below asserts every entry is STILL
 * missing, so the moment someone adds the migration this fails and tells them to
 * delete the tolerance. It cannot rot into a permanent excuse list.
 */
const TOLERATED: ReadonlySet<string> = new Set<string>([]);

function walk(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name)) {
      out.push(p);
    }
  }
}

/**
 * Collect relations referenced in a genuine SQL position.
 *
 * A bare /skynet\.(\w+)/ is far too broad and I proved it on the first run: it
 * reported 19 "missing relations" of which 13 were noise — `skynet.xdcindia`
 * from the hostname `skynet.xdcindia.com`, `skynet.conf` and `skynet.sh` and
 * `skynet.sql` from filenames, `skynet.register` from a URL path,
 * `skynet.admintoken` from an identifier, and `skynet.cleanup_old_metrics`
 * which is a FUNCTION, not a table. A guard that cries wolf 13 times out of 19
 * gets muted within a week, so precision here is the difference between a
 * control and a nuisance.
 *
 * So: require a SQL keyword immediately before the reference. That covers every
 * position where a missing relation actually raises 42P01 — including JOIN,
 * which is what breaks /api/v1/alerts/rules via a LEFT JOIN, and which a
 * FROM-only pattern would have missed.
 *
 * Function calls need no special exclusion: `SELECT skynet.cleanup_old_metrics()`
 * has no FROM/JOIN/INTO before it, so the keyword requirement already drops it.
 * I first tried an explicit `(?!\s*\()` lookahead to exclude routines and it
 * caused a FALSE NEGATIVE — `INSERT INTO skynet.node_actions (node_id, ...)`
 * was skipped because the COLUMN LIST looks like a call. That is the most common
 * INSERT form, and missing a real reference is worse than the noise the
 * lookahead was meant to remove, so it is gone.
 *
 * Trailing-underscore names (`skynet.sanctions_screening_`,
 * `skynet.chain_indexer_`) are template literals split across lines mid-
 * identifier. They cannot be resolved without evaluating the interpolation, so
 * they are skipped rather than guessed at — documented here so the omission is
 * a decision rather than an oversight.
 */
function referencedRelations(): Map<string, string[]> {
  const files: string[] = [];
  for (const d of SCANNED) walk(path.join(DASHBOARD, d), files);

  const re =
    /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM|TABLE)\s+skynet\.([a-z_][a-z0-9_]*)\b/gi;
  const found = new Map<string, string[]>();
  for (const f of files) {
    let content: string;
    try {
      content = fs.readFileSync(f, 'utf-8');
    } catch {
      continue;
    }
    for (const m of content.matchAll(re)) {
      const rel = (m[1] ?? '').toLowerCase();
      // Skip identifiers truncated by a line-broken template literal.
      if (!rel || rel.endsWith('_')) continue;
      const rec = found.get(rel) ?? [];
      if (!rec.includes(path.relative(DASHBOARD, f)) && rec.length < 5) {
        rec.push(path.relative(DASHBOARD, f));
      }
      found.set(rel, rec);
    }
  }
  return found;
}

describe('#1042: every referenced skynet relation exists in the migrated schema', () => {
  let pool: Pool;
  let existing: Set<string>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: inject('itestDatabaseUrl'), max: 2 });
    // Relations AND routines. Views/matviews are included because code does not
    // care which kind a relation is, only that querying it does not raise.
    //
    // pg_proc matters for a real case: `SELECT * FROM skynet.cleanup_old_metrics()`
    // is a set-returning function, so it appears after FROM like a table but lives
    // in pg_proc, not pg_class. Checking only pg_class reported it as missing —
    // a false positive on entirely correct code. Union the two rather than
    // special-casing the name, so the next set-returning function is fine too.
    const res = await pool.query(
      `SELECT c.relname AS name
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'skynet'
          AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
        UNION
       SELECT p.proname AS name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'skynet'`
    );
    existing = new Set(res.rows.map((r: { name: string }) => r.name.toLowerCase()));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('the census and the schema both loaded (else this test proves nothing)', () => {
    expect(referencedRelations().size).toBeGreaterThan(20);
    expect(existing.size).toBeGreaterThan(50);
  });

  it('references no relation that migrations/ does not create', () => {
    const missing: string[] = [];
    for (const [rel, files] of referencedRelations()) {
      if (existing.has(rel) || TOLERATED.has(rel)) continue;
      missing.push(`  skynet.${rel}  ←  ${files.join(', ')}`);
    }

    expect(
      missing,
      missing.length === 0
        ? ''
        : `${missing.length} relation(s) are queried by code but are NOT created by migrations/.\n` +
            `Every one of these raises 42P01 (undefined_table) at runtime — this is #1042.\n` +
            `Fix the migration, delete the reader, or (arguing for it in review) add to TOLERATED.\n\n` +
            missing.join('\n')
    ).toEqual([]);
  });

  // Self-cleaning: the moment a tolerated table gains a migration, this fails and
  // says to delete the tolerance. Without it TOLERATED silently becomes a
  // permanent excuse list, which is how #883's allowlist nearly went — `gap_blocks`
  // was already on that list when a fix scored a perfect 100 off it.
  it('every TOLERATED entry is still genuinely missing (delete the entry once fixed)', () => {
    const nowPresent = [...TOLERATED].filter((t) => existing.has(t));
    expect(
      nowPresent,
      `these are now created by migrations/ — remove them from TOLERATED: ${nowPresent.join(', ')}`
    ).toEqual([]);
  });

  it('every TOLERATED entry is still actually referenced (delete the entry if the reader went)', () => {
    // The other way a tolerance goes stale: the reader is deleted, so the entry
    // no longer documents anything and would mask a future re-introduction.
    const referenced = referencedRelations();
    const unreferenced = [...TOLERATED].filter((t) => !referenced.has(t));
    expect(
      unreferenced,
      `no code references these any more — remove them from TOLERATED: ${unreferenced.join(', ')}`
    ).toEqual([]);
  });

  it('TOLERATED never grows past the six known from #1042', () => {
    // Shrink-only. A seventh missing table is a new defect and must fail the
    // suite rather than be quietly appended here.
    expect(TOLERATED.size).toBeLessThanOrEqual(6);
  });
});
