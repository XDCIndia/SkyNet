#!/usr/bin/env node
/**
 * schema-check.mjs
 *
 * Local equivalent of the CI schema-drift gate (migration-smoke job).
 *
 * What it does:
 *   1. Runs pg_dump against the local DB (DATABASE_URL or default skynet creds)
 *   2. Normalises both the live dump and lib/db/schema.sql (strips SET/comments)
 *   3. Diffs them.  Any difference means schema.sql is stale.
 *
 * Usage:
 *   npm run schema:check
 *   # or directly:
 *   DATABASE_URL=postgresql://skynet:skynet@localhost:5432/skynet node scripts/schema-check.mjs
 *
 * On drift it prints the diff and exits 1 so it can gate a pre-push hook.
 * Run `npm run schema:dump` to regenerate schema.sql from the live DB.
 *
 * NOTE: Requires pg_dump (PostgreSQL client tools) to be installed locally.
 * Install on macOS: brew install libpq && brew link --force libpq
 */

import { execSync, spawnSync } from 'child_process';
import { readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const schemaPath = join(root, 'lib', 'db', 'schema.sql');
const normScript = join(__dirname, 'normalize-schema-dump.mjs');

// Parse connection details from DATABASE_URL or fall back to defaults
const dbUrl = process.env.DATABASE_URL ?? 'postgresql://skynet:skynet@localhost:5432/skynet';

let host = 'localhost';
let port = '5432';
let user = 'skynet';
let password = 'skynet';
let dbname = 'skynet';

try {
  const url = new URL(dbUrl);
  host = url.hostname || host;
  port = url.port || port;
  user = url.username || user;
  password = url.password || password;
  dbname = url.pathname.replace(/^\//, '') || dbname;
} catch {
  process.stderr.write(`Warning: Could not parse DATABASE_URL, using defaults.\n`);
}

const dumpFile = join(tmpdir(), `skynet-schema-check-${Date.now()}.sql`);
const actualNorm = join(tmpdir(), `skynet-actual-norm-${Date.now()}.sql`);
const expectedNorm = join(tmpdir(), `skynet-expected-norm-${Date.now()}.sql`);

function cleanup() {
  for (const f of [dumpFile, actualNorm, expectedNorm]) {
    try { unlinkSync(f); } catch { /* ignore */ }
  }
}

process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// Check pg_dump is available
const pgDumpCheck = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' });
if (pgDumpCheck.status !== 0) {
  process.stderr.write(
    'ERROR: pg_dump not found. Install PostgreSQL client tools:\n' +
    '  macOS:  brew install libpq && brew link --force libpq\n' +
    '  Ubuntu: sudo apt-get install postgresql-client\n'
  );
  process.exit(1);
}

process.stdout.write('[schema:check] Dumping live schema...\n');

const dumpResult = spawnSync(
  'pg_dump',
  [
    `--host=${host}`,
    `--port=${port}`,
    `--username=${user}`,
    '--dbname=' + dbname,
    '--schema-only',
    '--no-owner',
    '--no-privileges',
    '--schema=skynet',
  ],
  {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: password },
  }
);

if (dumpResult.status !== 0) {
  process.stderr.write(
    `ERROR: pg_dump failed (exit ${dumpResult.status}):\n${dumpResult.stderr}\n\n` +
    'Is the database running? Check DATABASE_URL or start Postgres locally.\n'
  );
  process.exit(1);
}

writeFileSync(dumpFile, dumpResult.stdout, 'utf8');

// Normalise both files
function normalise(src) {
  const result = spawnSync('node', [normScript, src], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(`ERROR: normalisation failed: ${result.stderr}\n`);
    process.exit(1);
  }
  return result.stdout;
}

writeFileSync(actualNorm, normalise(dumpFile), 'utf8');
writeFileSync(expectedNorm, normalise(schemaPath), 'utf8');

process.stdout.write('[schema:check] Comparing normalised dumps...\n');

const diffResult = spawnSync(
  'diff',
  ['-u', expectedNorm, actualNorm],
  { encoding: 'utf8' }
);

if (diffResult.status === 0) {
  process.stdout.write('[schema:check] PASS — lib/db/schema.sql matches the live database. No drift.\n');
  process.exit(0);
} else {
  process.stderr.write(
    '\n[schema:check] FAIL — lib/db/schema.sql is out of sync with the live database.\n\n' +
    'Diff (lines removed from schema.sql start with -, lines only in DB start with +):\n\n' +
    diffResult.stdout +
    '\nTo fix: run `npm run schema:dump` then commit the updated lib/db/schema.sql.\n'
  );
  process.exit(1);
}
