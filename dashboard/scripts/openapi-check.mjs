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
import {
  scanRoutes,
  parseSpecPaths,
  parseSpecDetails,
  splitSourceByMethod,
  extractStatusCodes,
  extractQueryParams,
} from './openapi-routes.mjs';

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

// ─────────────────────────────────────────────────────────────────────────────
// Accuracy check (#982): the coverage gate above only proves every route has
// *a* spec entry, not that the entry is correct — that's how the spec drifted
// (watchdog POST documented 201 when the handler always returns 200; the
// audit log documented a `page` parameter the handler never reads, while
// silently accepting the `offset` it actually uses). This is a best-effort,
// regex-based comparison (see openapi-routes.mjs), so mismatches are reported
// as warnings, not coverage errors — it does not fail the build.
// ─────────────────────────────────────────────────────────────────────────────

const specDetails = parseSpecDetails(readFileSync(SPEC_PATH, 'utf8'));
const driftWarnings = [];
for (const route of routes) {
  const source = readFileSync(route.file, 'utf8');
  const chunks = splitSourceByMethod(source);
  for (const method of route.methods) {
    const chunk = chunks[method];
    if (!chunk) continue;
    const details = specDetails.get(`${method.toLowerCase()} ${route.path}`);
    if (!details) continue;

    const actualCodes = extractStatusCodes(chunk);
    // 400 (generic "bad JSON" / "missing required field" guard) and 500
    // (generic unhandled-error catch block) are near-universal across this
    // codebase's handlers and are not consistently enumerated per-route in
    // the spec by convention — including them here would bury the signal
    // this check exists for under hundreds of pre-existing, unrelated
    // warnings. Every other code (2xx, 401/403/404/409/429/502/503, ...) is
    // specific enough per-route to be worth flagging.
    const GENERIC_CODES = new Set(['400', '500']);
    for (const code of actualCodes) {
      if (GENERIC_CODES.has(code)) continue;
      if (!details.statusCodes.has(code)) {
        driftWarnings.push(
          `STATUS DRIFT    ${method} ${route.path}  code returns ${code}, not documented (${route.file})`
        );
      }
    }

    const actualParams = extractQueryParams(chunk);
    for (const param of actualParams) {
      if (!details.queryParams.has(param)) {
        driftWarnings.push(
          `PARAM DRIFT     ${method} ${route.path}  code reads query param '${param}', not documented (${route.file})`
        );
      }
    }
    for (const param of details.queryParams) {
      if (!actualParams.has(param)) {
        driftWarnings.push(
          `PARAM DRIFT     ${method} ${route.path}  spec documents query param '${param}', code never reads it (${route.file})`
        );
      }
    }
  }
}

if (!QUIET) {
  console.log(
    `[openapi-check] ${routes.length} route handlers scanned, ${spec.size} spec paths in ${SPEC_PATH}`
  );
}
for (const warning of warnings) console.warn(`[openapi-check] WARNING: ${warning}`);
for (const warning of driftWarnings) console.warn(`[openapi-check] WARNING: ${warning}`);

if (errors.length > 0) {
  for (const error of errors) console.error(`[openapi-check] ERROR: ${error}`);
  console.error(
    `\n[openapi-check] ${errors.length} coverage gap(s). ` +
      `Run \`node scripts/gen-openapi.mjs\` to scaffold missing entries, then hand-fill openapi.yaml.`
  );
  process.exit(1);
}

console.log(
  `[openapi-check] OK — every route handler is documented ` +
    `(${warnings.length} coverage warning(s), ${driftWarnings.length} accuracy warning(s))`
);
