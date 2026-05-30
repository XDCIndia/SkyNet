#!/usr/bin/env node
/**
 * tsc-baseline-check.mjs
 *
 * Sprint 7 Day 2 — typecheck baseline gate (#137)
 *
 * Runs `tsc --noEmit` and compares the error count + fingerprints against
 * .tsc-baseline.txt. Fails ONLY if new errors appear beyond the baseline.
 *
 * Fingerprint format: "<file>:<line>:<col>:TS<code>"
 * This is stable across whitespace-only diffs and tolerant of minor line shifts.
 *
 * Usage (CI):
 *   node scripts/tsc-baseline-check.mjs
 *
 * To update the baseline (after intentionally fixing errors):
 *   node scripts/tsc-baseline-check.mjs --update
 */

import { execSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname, relative } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = join(__dirname, '..');
const BASELINE_FILE = join(DASHBOARD_DIR, '.tsc-baseline.txt');
const UPDATE = process.argv.includes('--update');

// Run tsc and capture stderr+stdout (tsc writes errors to stdout)
let tscOutput = '';
try {
  tscOutput = execSync('npx tsc --noEmit 2>&1', {
    cwd: DASHBOARD_DIR,
    encoding: 'utf8',
    // Don't throw — we want the output even when there are errors
  });
} catch (err) {
  tscOutput = err.stdout || '';
}

// Parse error fingerprints from tsc output lines like:
//   app/foo/bar.tsx(42,7): error TS2345: ...
const errorRegex = /^(.+?)\((\d+),(\d+)\): error (TS\d+):/gm;
const currentErrors = new Set();
let m;
while ((m = errorRegex.exec(tscOutput)) !== null) {
  const [, file, line, col, code] = m;
  // Normalise path to be relative to dashboard/ for portability
  const relFile = relative(DASHBOARD_DIR, join(DASHBOARD_DIR, file)).replace(/\\/g, '/');
  currentErrors.add(`${relFile}:${line}:${col}:${code}`);
}

if (UPDATE) {
  const sorted = [...currentErrors].sort();
  writeFileSync(BASELINE_FILE, sorted.join('\n') + (sorted.length ? '\n' : ''), 'utf8');
  console.log(`[tsc-baseline] Updated baseline with ${sorted.length} error fingerprint(s) → ${BASELINE_FILE}`);
  process.exit(0);
}

// Load baseline
let baseline = new Set();
if (existsSync(BASELINE_FILE)) {
  const lines = readFileSync(BASELINE_FILE, 'utf8').split('\n').filter(Boolean);
  baseline = new Set(lines);
} else {
  console.warn(`[tsc-baseline] No baseline file found at ${BASELINE_FILE}. Treating all current errors as new.`);
  console.warn('[tsc-baseline] Run with --update to generate a baseline from the current state.');
}

// New errors = in current but not in baseline
const newErrors = [...currentErrors].filter(e => !baseline.has(e));
// Fixed errors = in baseline but not current (informational only)
const fixedErrors = [...baseline].filter(e => !currentErrors.has(e));

console.log(`[tsc-baseline] Baseline: ${baseline.size} | Current: ${currentErrors.size} | New: ${newErrors.length} | Fixed: ${fixedErrors.size}`);

if (fixedErrors.length > 0) {
  console.log(`\n  Errors fixed since baseline (run --update to record):`);
  fixedErrors.forEach(e => console.log(`    - ${e}`));
}

if (newErrors.length > 0) {
  console.error(`\n[tsc-baseline] FAILED: ${newErrors.length} new TypeScript error(s) introduced:\n`);
  newErrors.forEach(e => console.error(`  NEW: ${e}`));
  console.error(
    '\nFix the errors above, or if they are intentional pre-existing errors,\n' +
    'update the baseline:\n' +
    '  node scripts/tsc-baseline-check.mjs --update\n'
  );
  process.exit(1);
}

console.log('\n[tsc-baseline] No new TypeScript errors. Baseline check passed.');
