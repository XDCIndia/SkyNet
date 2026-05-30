#!/usr/bin/env node
/**
 * check-bundle-budget.mjs
 *
 * Sprint 7 Day 2 — bundle-budget advisory gate (#142)
 *
 * Reads .next/build-manifest.json and asserts:
 *  - Shared (common) chunks: each file < SHARED_BUDGET_KB (default 200 KB)
 *  - Per-page chunks: each file < PAGE_BUDGET_KB (default 50 KB)
 *
 * Exits 1 if any file exceeds its budget. Budgets are intentionally
 * permissive to start — tighten as the team opts in.
 *
 * Usage (called from CI after `npm run build`):
 *   node scripts/check-bundle-budget.mjs
 *   SHARED_BUDGET_KB=200 PAGE_BUDGET_KB=50 node scripts/check-bundle-budget.mjs
 */

import { readFileSync, statSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NEXT_DIR = join(__dirname, '..', '.next');
const MANIFEST_PATH = join(NEXT_DIR, 'build-manifest.json');

const SHARED_BUDGET_KB = parseInt(process.env.SHARED_BUDGET_KB ?? '200', 10);
const PAGE_BUDGET_KB = parseInt(process.env.PAGE_BUDGET_KB ?? '50', 10);

if (!existsSync(MANIFEST_PATH)) {
  console.error(`ERROR: ${MANIFEST_PATH} not found. Run 'npm run build' first.`);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

let failures = 0;
let checked = 0;

function checkFile(filePath, budgetKB, label) {
  const fullPath = join(NEXT_DIR, filePath.replace(/^\/_next\//, ''));
  if (!existsSync(fullPath)) return; // build artifact may not be on disk in all runners

  const bytes = statSync(fullPath).size;
  const kb = bytes / 1024;
  checked++;

  if (kb > budgetKB) {
    console.error(`  OVER  [${label}] ${filePath} — ${kb.toFixed(1)} KB > ${budgetKB} KB budget`);
    failures++;
  } else {
    console.log(`  OK    [${label}] ${filePath} — ${kb.toFixed(1)} KB`);
  }
}

console.log(`[bundle-budget] Shared budget: ${SHARED_BUDGET_KB} KB  |  Per-page budget: ${PAGE_BUDGET_KB} KB\n`);

// Check shared/common chunks from the __app entry (First-Load JS shared across all pages)
const sharedFiles = manifest.pages?.['/_app'] ?? [];
for (const file of sharedFiles) {
  if (file.endsWith('.js')) {
    checkFile(file, SHARED_BUDGET_KB, 'shared');
  }
}

// Check per-page chunks (page-specific JS only, not shared)
for (const [page, files] of Object.entries(manifest.pages ?? {})) {
  if (page === '/_app' || page === '/_error' || page === '/_document') continue;
  const pageSpecific = files.filter(f => f.endsWith('.js') && !sharedFiles.includes(f));
  for (const file of pageSpecific) {
    checkFile(file, PAGE_BUDGET_KB, `page:${page}`);
  }
}

if (checked === 0) {
  console.warn('[bundle-budget] WARNING: No JS files found in build manifest. Skipping budget check.');
  process.exit(0);
}

console.log(`\n[bundle-budget] Checked ${checked} file(s). Failures: ${failures}`);

if (failures > 0) {
  console.error(
    `\n[bundle-budget] ${failures} file(s) exceed their budget.\n` +
    'To investigate: ANALYZE=true npm run build — then check the bundle-analyzer report.\n' +
    'To adjust budgets: set SHARED_BUDGET_KB / PAGE_BUDGET_KB env vars or update this script.'
  );
  process.exit(1);
}
