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
    return true;
  })
  .map(line => line.trimEnd())
  .join('\n');

process.stdout.write(normalised + '\n');
