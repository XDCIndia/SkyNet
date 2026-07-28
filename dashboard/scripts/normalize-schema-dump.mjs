#!/usr/bin/env node
/**
 * normalize-schema-dump.mjs
 *
 * Strips version-volatile noise from a pg_dump --schema-only output so that
 * two dumps of the same logical schema (potentially from different Postgres
 * minor versions) compare identically.
 *
 * What is stripped (order-preserving — NOT sorted):
 *   - Lines beginning with "SET " (session-config statements)
 *   - Lines beginning with "SELECT pg_catalog.set_config(" (search_path reset)
 *   - Comment lines beginning with "--"
 *   - Blank lines
 *   - Trailing whitespace on every line
 *   - #795: \restrict / \unrestrict psql meta-commands. pg_dump 17+ emits a
 *     matching pair of these (with a random per-dump token) around
 *     schema-only output; pg_dump 16 and earlier does not. Whether they show
 *     up depends solely on which pg_dump binary happens to be on PATH — a
 *     contributor's laptop and the CI runner can disagree — so they are
 *     exactly the version-volatile noise this script exists to strip. Left
 *     in, a dump taken with pg_dump 17 never normalises equal to one taken
 *     with pg_dump 16, and the schema-drift gate fails on tooling drift that
 *     has nothing to do with the actual schema.
 *   - #795: the "IF NOT EXISTS" guard on CREATE TABLE / CREATE INDEX /
 *     CREATE UNIQUE INDEX statements. lib/db/schema.sql is hand-maintained to
 *     carry these guards (db:init:legacy needs to survive re-running against
 *     a partially-created database), but a live pg_dump of an already-built
 *     database never emits them — pg_dump reports what exists, not how to
 *     idempotently create it. Without normalising this away, schema.sql can
 *     never diff-equal a live dump even when the two schemas are identical,
 *     which is exactly the false-positive this gate must not produce.
 *
 * What is kept:
 *   - All CREATE TABLE / CREATE INDEX / CREATE FUNCTION / CREATE TRIGGER DDL
 *   - ALTER TABLE … DEFAULT, ADD CONSTRAINT, etc.
 *   - CREATE SEQUENCE, ALTER SEQUENCE
 *   - Everything else that isn't noise
 *
 * Usage:
 *   node scripts/normalize-schema-dump.mjs <path-to-dump.sql>
 *   # Outputs normalised SQL to stdout
 *
 * Used by:
 *   - CI (migration-smoke job, schema-drift gate step)
 *   - npm run schema:check  (local equivalent)
 */

import { readFileSync } from 'fs';

const filePath = process.argv[2];
if (!filePath) {
  process.stderr.write('Usage: normalize-schema-dump.mjs <path-to-dump.sql>\n');
  process.exit(1);
}

const raw = readFileSync(filePath, 'utf8');

const normalised = raw
  .split('\n')
  .filter(line => {
    const trimmed = line.trimEnd();
    // Drop blank lines
    if (trimmed === '') return false;
    // Drop comment lines
    if (trimmed.startsWith('--')) return false;
    // Drop SET session config statements
    if (/^SET\s+\w/i.test(trimmed)) return false;
    // Drop SELECT pg_catalog.set_config (search_path noise)
    if (/^SELECT\s+pg_catalog\.set_config\s*\(/i.test(trimmed)) return false;
    // #795: drop pg_dump 17+'s \restrict / \unrestrict meta-commands
    if (/^\\(un)?restrict\b/i.test(trimmed)) return false;
    return true;
  })
  .map(line => {
    const trimmed = line.trimEnd();
    // #795: normalise away the CREATE ... IF NOT EXISTS guard so a
    // hand-maintained, idempotency-guarded schema.sql compares equal to an
    // unguarded live pg_dump of the same schema.
    return trimmed
      .replace(/^CREATE TABLE IF NOT EXISTS (skynet\.)/i, 'CREATE TABLE $1')
      .replace(/^CREATE INDEX IF NOT EXISTS (\S+)/i, 'CREATE INDEX $1')
      .replace(/^CREATE UNIQUE INDEX IF NOT EXISTS (\S+)/i, 'CREATE UNIQUE INDEX $1');
  })
  .join('\n');

process.stdout.write(normalised + '\n');
