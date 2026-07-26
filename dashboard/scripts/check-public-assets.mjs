#!/usr/bin/env node
/**
 * #461 / #447: assets in public/ are shipped verbatim — Next.js does not
 * compile, lint, or type-check them, so a syntax error in public/sw.js
 * (#447) was caught by no gate. This script runs `node --check` over every
 * .js file under public/ so a broken static asset fails CI before merge.
 *
 * Usage: node scripts/check-public-assets.mjs [public-dir]
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const publicDir = process.argv[2]
  ? process.argv[2]
  : fileURLToPath(new URL('../public', import.meta.url));

function collectJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

const files = collectJsFiles(publicDir).sort();

// An empty gate is a broken gate — fail rather than silently pass.
if (files.length === 0) {
  console.error(`check-public-assets: no JS files found under ${publicDir}`);
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    console.log(`OK    ${relative(publicDir, file)}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${relative(publicDir, file)}`);
    console.error(String(err.stderr ?? err.message));
  }
}

if (failed > 0) {
  console.error(`check-public-assets: ${failed} of ${files.length} public JS assets failed syntax check`);
  process.exit(1);
}

console.log(`check-public-assets: ${files.length} public JS assets OK`);
