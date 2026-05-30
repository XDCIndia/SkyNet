#!/usr/bin/env node
/**
 * check-schema-tables.mjs
 *
 * Sprint 7 Day 2 — schema-drift gate (part 2 of migration-smoke job)
 *
 * Opens lib/db/schema.sql, parses every CREATE TABLE skynet.<name>, then
 * runs SELECT 1 FROM skynet.<name> LIMIT 0 against the live DB.
 *
 * Fails with exit code 1 if any table declared in schema.sql is missing
 * from the DB after migrations have run — catches drift between schema.sql
 * and the actual migrations result.
 *
 * Usage (called from CI after `npm run db:migrate`):
 *   DATABASE_URL=postgresql://... node scripts/check-schema-tables.mjs
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const { Pool } = pg;

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(__dirname, '..', 'lib', 'db', 'schema.sql');

const sql = readFileSync(schemaPath, 'utf8');

// Parse all CREATE TABLE skynet.<table_name> declarations
const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?skynet\.(\w+)/gi;
const tables = [];
let match;
while ((match = tableRegex.exec(sql)) !== null) {
  tables.push(match[1]);
}

if (tables.length === 0) {
  console.error('ERROR: No tables found in schema.sql — check the regex or file path.');
  process.exit(1);
}

console.log(`[check-schema-tables] Found ${tables.length} tables in schema.sql:`);
tables.forEach(t => console.log(`  - skynet.${t}`));
console.log('');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

let failed = false;

for (const table of tables) {
  try {
    await pool.query(`SELECT 1 FROM skynet.${table} LIMIT 0`);
    console.log(`  OK  skynet.${table}`);
  } catch (err) {
    console.error(`  FAIL skynet.${table} — ${err.message}`);
    failed = true;
  }
}

await pool.end();

if (failed) {
  console.error(
    '\n[check-schema-tables] FAILED: One or more tables declared in schema.sql are missing\n' +
    'from the database after migrations ran. This means:\n' +
    '  a) A migration is missing the CREATE TABLE statement, OR\n' +
    '  b) schema.sql was updated without a corresponding migration.\n\n' +
    'Fix: add the missing migration, then regenerate schema.sql:\n' +
    '  npm run schema:dump\n'
  );
  process.exit(1);
}

console.log(`\n[check-schema-tables] All ${tables.length} tables verified. No schema drift.`);
