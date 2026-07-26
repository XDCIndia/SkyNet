#!/usr/bin/env node
/**
 * openapi-check.mjs
 *
 * OpenAPI coverage gate (#504). Fails (exit 1) when any route handler under
 * `app/api/**` — or any exported HTTP method on it — is missing from
 * `openapi.yaml`. Spec entries with no backing route are reported as
 * warnings only (run `node scripts/gen-openapi.mjs` to prune them).
 *
 * Usage (from dashboard/):
 *   node scripts/openapi-check.mjs [--app-dir <dir>] [--spec <file>] [--quiet]
 *
 * CI wiring: add a step running `node scripts/openapi-check.mjs` from the
 * dashboard directory (see docs/API.md → "OpenAPI specification"). This
 * script intentionally lives outside .github/workflows so it can be reused
 * by any pipeline.
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { scanRoutes, parseSpecPaths } from './openapi-routes.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : null;
}

const APP_DIR = arg('--app-dir') ?? join(__dirname, '..', 'app', 'api');
const SPEC_PATH = arg('--spec') ?? join(__dirname, '..', 'openapi.yaml');
const QUIET = process.argv.includes('--quiet');

const routes = scanRoutes(APP_DIR);
const spec = parseSpecPaths(readFileSync(SPEC_PATH, 'utf8'));

const errors = [];
for (const route of routes) {
  const documented = spec.get(route.path);
  if (!documented) {
    errors.push(`MISSING PATH    ${route.path}  (${route.file})`);
    continue;
  }
  for (const method of route.methods) {
    if (!documented.has(method.toLowerCase())) {
      errors.push(`MISSING METHOD  ${method} ${route.path}  (${route.file})`);
    }
  }
}

const warnings = [];
for (const specPath of spec.keys()) {
  if (!routes.some((r) => r.path === specPath)) {
    warnings.push(`STALE SPEC ENTRY  ${specPath} (no route handler — run scripts/gen-openapi.mjs to prune)`);
  }
}

if (!QUIET) {
  console.log(
    `[openapi-check] ${routes.length} route handlers scanned, ${spec.size} spec paths in ${SPEC_PATH}`
  );
}
for (const warning of warnings) console.warn(`[openapi-check] WARNING: ${warning}`);

if (errors.length > 0) {
  for (const error of errors) console.error(`[openapi-check] ERROR: ${error}`);
  console.error(
    `\n[openapi-check] ${errors.length} coverage gap(s). ` +
      `Run \`node scripts/gen-openapi.mjs\` to scaffold missing entries, then hand-fill openapi.yaml.`
  );
  process.exit(1);
}

console.log(`[openapi-check] OK — every route handler is documented (${warnings.length} warning(s))`);
