#!/usr/bin/env node
/**
 * check-migration-ids.mjs
 *
 * PR-time migration-id gate (#885).
 *
 * Migration id collisions have caused three separate production incidents
 * (#778, #774, #228). `lib/db/migrate.ts` already hard-fails on a duplicate
 * numeric id (#453) — correct, but it only fires at apply/startup time,
 * which is the worst possible moment to discover it. This script runs the
 * same check (plus a couple of adjacent "declared but not wired up right"
 * failure modes) BEFORE merge, so it can gate a PR or a pre-commit hook
 * instead of bricking a deploy.
 *
 * Checks (hard failures, exit 1):
 *   1. Duplicate id       — more than one `NNN_*.up.sql` sharing an id.
 *   2. Missing down       — an `NNN_*.up.sql` with no matching `.down.sql`,
 *                           unless NNN is in KNOWN_MISSING_DOWN_IDS (a fixed,
 *                           frozen allowlist of migrations that predate the
 *                           down-file convention — see comment below).
 *   3. Orphan down        — an `NNN_*.down.sql` with no matching `.up.sql`.
 *   4. Loose file         — `NNN_name.sql` (no `.up`/`.down` suffix). The
 *                           runner silently ignores these and then hard-blocks
 *                           startup (`assertNoLooseSqlFiles` in
 *                           lib/db/migrate.ts) — same bug class, worth
 *                           catching here too.
 *
 * Checks (soft warnings, exit 0):
 *   5. Non-idempotent DDL — CREATE TABLE/INDEX, ALTER TABLE ADD COLUMN, or
 *                           DROP TABLE/INDEX/CONSTRAINT without the
 *                           IF [NOT] EXISTS guard this repo's migrations
 *                           otherwise rely on. Not every migration already on
 *                           `main` passes this (e.g. 035's
 *                           `CREATE UNIQUE INDEX` / `DROP CONSTRAINT` have no
 *                           guard), so this is a warning, not a gate, until
 *                           the tree is clean — see migrations/README.md.
 *
 * Deliberately NOT checked: gaps in the numeric sequence. Id 222 is a known,
 * intentional gap (an id was assigned to an agent that ended up not needing
 * one) and the runner tolerates gaps fine (verified in #795). A gate that
 * fails on gaps invites someone to "fix" the gap by renumbering a live
 * migration, which is a much worse outcome than a hole in the sequence.
 *
 * Usage:
 *   node scripts/check-migration-ids.mjs [--dir <migrations-dir>] [--quiet]
 *
 * Exit code 0 = pass (warnings may still print). Exit code 1 = at least one
 * hard failure above.
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Ids whose .up.sql predates the "every migration gets a .down.sql" norm.
// This list is FROZEN by design: it must never grow. If a *new* migration
// legitimately can't be rolled back, that is a design conversation, not a
// reason to add its id here.
const KNOWN_MISSING_DOWN_IDS = new Set([
  2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 21, 41,
]);

const FILE_RE = /^(\d+)_(.+)\.(up|down)\.sql$/;
const LOOSE_RE = /^\d+_.+\.sql$/;

function pad(id) {
  return String(id).padStart(3, '0');
}

/**
 * Scan `dir` and return { errors, warnings, maxId, nextFreeId, fileCount }.
 * Pure function — no process.exit, no console — so it can be reused from
 * tests as well as this CLI.
 */
export function checkMigrations(dir) {
  const errors = [];
  const warnings = [];

  let entries;
  try {
    entries = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());
  } catch (err) {
    return {
      errors: [`Cannot read migrations directory "${dir}": ${err.message}`],
      warnings: [],
      maxId: 0,
      nextFreeId: 1,
      fileCount: 0,
    };
  }

  const filesById = new Map(); // id -> { up: string[], down: string[] }
  const loose = [];
  let maxId = 0;

  for (const file of entries) {
    const m = file.match(FILE_RE);
    if (m) {
      const id = parseInt(m[1], 10);
      const direction = m[3];
      if (!filesById.has(id)) filesById.set(id, { up: [], down: [] });
      filesById.get(id)[direction].push(file);
      if (id > maxId) maxId = id;
      continue;
    }
    // Doesn't match `NNN_name.up|down.sql` — if it's still `NNN_name.sql`
    // shaped, it's a loose file the runner will silently ignore. Anything
    // else (README.md, dotfiles, directories) is not a migration file at
    // all; skip it rather than crash on it.
    if (LOOSE_RE.test(file)) {
      loose.push(file);
    }
  }

  const nextFreeId = maxId + 1;

  // 1. Duplicate ids: more than one .up.sql claiming the same id.
  for (const [id, f] of [...filesById.entries()].sort((a, b) => a[0] - b[0])) {
    if (f.up.length > 1) {
      errors.push(
        `DUPLICATE ID ${pad(id)}: ${f.up.join(', ')}\n` +
          `    ${f.up.length} files declare id ${pad(id)}; each migration id must be unique ` +
          `(this is exactly the class of bug behind #778/#774/#228).\n` +
          `    Remedy: renumber the newer file(s). Current max id on this tree is ${pad(maxId)}; ` +
          `the next free id is ${pad(nextFreeId)}.`
      );
    }
  }

  // 2 & 3. Missing/orphan down pairs.
  for (const [id, f] of [...filesById.entries()].sort((a, b) => a[0] - b[0])) {
    if (f.up.length === 1 && f.down.length === 0 && !KNOWN_MISSING_DOWN_IDS.has(id)) {
      const downName = f.up[0].replace(/\.up\.sql$/, '.down.sql');
      errors.push(
        `MISSING DOWN for id ${pad(id)}: ${f.up[0]} has no matching ${downName}.\n` +
          `    Remedy: add ${downName}. If this migration is genuinely irreversible, that's a ` +
          `deliberate exception, not a default — add ${id} to KNOWN_MISSING_DOWN_IDS in ` +
          `check-migration-ids.mjs with a comment explaining why.`
      );
    }
    if (f.down.length > 0 && f.up.length === 0) {
      errors.push(
        `ORPHAN DOWN for id ${pad(id)}: ${f.down.join(', ')} has no matching .up.sql.\n` +
          `    Remedy: add the missing .up.sql, or delete the orphaned .down.sql.`
      );
    }
  }

  // 4. Loose files (no .up/.down suffix) — same bug class the runner
  // already hard-blocks startup on (assertNoLooseSqlFiles in
  // lib/db/migrate.ts); catch it before merge instead.
  if (loose.length > 0) {
    errors.push(
      `LOOSE FILE(S): ${loose.join(', ')}\n` +
        `    These match "NNN_name.sql" but not "NNN_name.up.sql"/"NNN_name.down.sql" — the ` +
        `runner silently ignores them and then hard-blocks startup.\n` +
        `    Remedy: rename to NNN_name.up.sql (and optionally NNN_name.down.sql).`
    );
  }

  // 5. Idempotency — warning only. See file header for why this isn't a
  // hard failure yet.
  for (const [, f] of [...filesById.entries()].sort((a, b) => a[0] - b[0])) {
    for (const file of f.up) {
      let sql;
      try {
        sql = readFileSync(join(dir, file), 'utf-8');
      } catch {
        continue;
      }
      for (const hit of findNonIdempotentStatements(sql)) {
        warnings.push(`${file}: ${hit} has no IF [NOT] EXISTS guard`);
      }
    }
  }

  return { errors, warnings, maxId, nextFreeId, fileCount: entries.length };
}

function findNonIdempotentStatements(sql) {
  // Strip line comments so a comment merely mentioning "CREATE INDEX" can't
  // false-positive.
  const stripped = sql.replace(/--.*$/gm, '');
  const hits = [];
  const patterns = [
    {
      re: /\bCREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)(\S+)/gi,
      label: (m) => `CREATE TABLE ${m[1]}`,
    },
    {
      re: /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?!IF\s+NOT\s+EXISTS\b)(\S+)/gi,
      label: (m) => `CREATE ${m[1] ?? ''}INDEX ${m[3]}`.replace(/\s+/g, ' '),
    },
    {
      re: /\bALTER\s+TABLE\s+(\S+)\s+ADD\s+COLUMN\s+(?!IF\s+NOT\s+EXISTS\b)(\S+)/gi,
      label: (m) => `ALTER TABLE ${m[1]} ADD COLUMN ${m[2]}`,
    },
    {
      re: /\bDROP\s+TABLE\s+(?!IF\s+EXISTS\b)(\S+)/gi,
      label: (m) => `DROP TABLE ${m[1]}`,
    },
    {
      re: /\bDROP\s+INDEX\s+(CONCURRENTLY\s+)?(?!IF\s+EXISTS\b)(\S+)/gi,
      label: (m) => `DROP INDEX ${m[2]}`,
    },
    {
      re: /\bDROP\s+CONSTRAINT\s+(?!IF\s+EXISTS\b)(\S+)/gi,
      label: (m) => `DROP CONSTRAINT ${m[1]}`,
    },
  ];
  for (const { re, label } of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(stripped)) !== null) {
      hits.push(label(m).replace(/[;,)]+$/, ''));
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function isMain() {
  return process.argv[1] === fileURLToPath(import.meta.url);
}

if (isMain()) {
  function arg(flag) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : null;
  }
  const DIR = arg('--dir') ?? join(__dirname, '..', 'migrations');
  const QUIET = process.argv.includes('--quiet');

  const { errors, warnings, maxId, nextFreeId, fileCount } = checkMigrations(DIR);

  if (!QUIET) {
    console.log(
      `[check-migration-ids] ${fileCount} file(s) scanned in ${DIR}; max id=${pad(maxId)}, next free id=${pad(nextFreeId)}`
    );
  }

  for (const warning of warnings) {
    console.warn(`[check-migration-ids] WARNING: ${warning}`);
  }

  if (errors.length > 0) {
    console.error('');
    for (const error of errors) {
      console.error(`[check-migration-ids] ERROR: ${error}\n`);
    }
    console.error(
      `[check-migration-ids] ${errors.length} blocking issue(s) found. Fix the id(s) above ` +
        `before merging — see dashboard/migrations/README.md for the migration-id convention.`
    );
    process.exit(1);
  }

  console.log(
    `[check-migration-ids] OK — no duplicate/missing/orphan/loose migration ids (${warnings.length} warning(s))`
  );
}
