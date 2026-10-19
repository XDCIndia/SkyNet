#!/usr/bin/env node
/**
 * gen-openapi.mjs
 *
 * OpenAPI spec generator/scaffolder (#504).
 *
 * Walks `app/api/**\/route.ts`, derives the route path + exported HTTP
 * methods for every handler, and reconciles them with `openapi.yaml`:
 *
 *   - paths/methods already documented are preserved VERBATIM (hand-filled
 *     descriptions, schemas and examples survive regeneration);
 *   - routes missing from the spec are scaffolded with a generated summary,
 *     generation tag (v1 / v2 / legacy), `deprecated: true` for unversioned
 *     legacy routes, and `security: []` when the handler source shows no
 *     auth pattern (heuristic — verify when hand-filling);
 *   - spec entries whose route handler no longer exists are dropped, with a
 *     warning printed to stderr.
 *
 * The file header (everything above `paths:` — info, servers, components,
 * tags) is preserved as-is. Bump the version / edit servers there by hand.
 *
 * Usage (from dashboard/):
 *   node scripts/gen-openapi.mjs            # rewrite openapi.yaml in place
 *   node scripts/gen-openapi.mjs --stdout   # print to stdout, do not write
 *
 * After scaffolding, hand-fill the important routes in openapi.yaml, then
 * re-run this script to confirm it is idempotent, and run
 * `node scripts/openapi-check.mjs` to verify full coverage.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { scanRoutes, parseSpecPaths, generationOf } from './openapi-routes.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(__dirname, '..', 'app', 'api');
const SPEC_PATH = join(__dirname, '..', 'openapi.yaml');
const WRITE = !process.argv.includes('--stdout');

const DEFAULT_HEAD = `openapi: 3.0.3
info:
  title: XDC SkyNet Dashboard API
  description: Fleet management and monitoring API for XDC Network nodes
  version: 1.0.0
  license:
    name: MIT

servers:
  - url: http://localhost:3005
    description: Local development

security:
  - BearerAuth: []

components:
  securitySchemes:
    BearerAuth:
      type: http
      scheme: bearer
      description: API key passed as Bearer token
`;

const VERB = { GET: 'Get', POST: 'Submit', PUT: 'Update', PATCH: 'Update', DELETE: 'Delete', HEAD: 'Check', OPTIONS: 'Describe' };

/**
 * Canonical replacement for each deprecated unversioned (legacy) route.
 * Values are woven into the scaffolded `description`; keep this map current
 * as v1/v2 coverage grows.
 */
const LEGACY_SUCCESSORS = {
  '/api/collector': 'Moved to `/api/v1/collector`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/diagnostics': 'Moved to `/api/v1/diagnostics`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/export/social-card': 'Moved to `/api/v1/export/social-card`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/fleet': 'Moved to `/api/v1/fleet`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/fleet/health': 'Moved to `/api/v1/fleet/health`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/incidents/replay': 'Moved to `/api/v1/incidents/replay`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/internal/metrics': 'Moved to `/api/v1/internal/metrics`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/localnet/status': 'Moved to `/api/v1/localnet/status`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/metrics': 'Moved to `/api/v1/metrics/nodes`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/metrics/prometheus': 'Redirects (308) to `/api/v1/metrics`.',
  '/api/nodes': 'Moved to `/api/v1/fleet/nodes`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/nodes/{id}/metrics': 'Moved to `/api/v1/fleet/nodes/{id}/metrics`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/notifications': 'Moved to `/api/v1/notifications/inbox`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/peers': 'Moved to `/api/v1/peers`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/peers/ban': 'Moved to `/api/v1/peers/ban`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/security/audit': 'Moved to `/api/v1/security/audit`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/security/expiry': 'Moved to `/api/v1/security/expiry`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/security/frontend-integrity': 'Moved to `/api/v1/security/frontend-integrity`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/security/nodes': 'Moved to `/api/v1/security/nodes`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades': 'Moved to `/api/v1/upgrade-plans`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/review': 'Moved to `/api/v1/upgrade-plans/review`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/audit': 'Moved to `/api/v1/upgrade-plans/{id}/audit`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/cancel': 'Moved to `/api/v1/upgrade-plans/{id}/cancel`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/continue': 'Moved to `/api/v1/upgrade-plans/{id}/continue`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/execute': 'Moved to `/api/v1/upgrade-plans/{id}/execute`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/logs': 'Moved to `/api/v1/upgrade-plans/{id}/logs`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/pause': 'Moved to `/api/v1/upgrade-plans/{id}/pause`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/progress': 'Moved to `/api/v1/upgrade-plans/{id}/progress`; this path re-exports the same handlers (deprecated, #1099).',
  '/api/upgrades/{id}/resume': 'Moved to `/api/v1/upgrade-plans/{id}/resume`; this path re-exports the same handlers (deprecated, #1099).',
};

function humanize(path, generation) {
  const prefix = generation === 'legacy' ? '/api/' : `/api/${generation}/`;
  return path
    .slice(prefix.length)
    .split('/')
    .filter((seg) => seg && !seg.startsWith('{'))
    .map((seg) => seg.replace(/-/g, ' '))
    .join(' ');
}

function scaffoldOperation(route, method) {
  const resource = humanize(route.path, route.generation) || 'root';
  const isCollectionGet = method === 'GET' && !route.path.split('/').pop().startsWith('{');
  const verb = method === 'GET' ? (isCollectionGet ? 'List' : 'Get') : VERB[method];
  const deprecated = route.generation === 'legacy';
  const lines = [];
  lines.push(`    ${method.toLowerCase()}:`);
  lines.push(`      summary: ${method === 'OPTIONS' ? `CORS preflight for ${resource}` : `${verb} ${resource}`}`);
  const successor = LEGACY_SUCCESSORS[route.path];
  lines.push(
    deprecated
      ? `      description: Deprecated unversioned route. ${successor ?? 'No public successor.'}`
      : `      description: Auto-generated scaffold — hand-fill request/response details.`
  );
  if (deprecated) {
    lines.push(`      deprecated: true`);
  }
  lines.push(`      tags: [${route.generation}]`);
  if (!route.secured) lines.push(`      security: []`);
  const params = [...route.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (params.length > 0) {
    lines.push(`      parameters:`);
    for (const param of params) {
      lines.push(`        - name: ${param}`);
      lines.push(`          in: path`);
      lines.push(`          required: true`);
      lines.push(`          schema:`);
      lines.push(`            type: string`);
    }
  }
  lines.push(`      responses:`);
  lines.push(`        '200':`);
  lines.push(`          description: Success`);
  return lines.join('\n');
}

/** Split existing spec text into head + Map<path, block text>. */
function splitSpec(yamlText) {
  const pathsIndex = yamlText.search(/^paths:\s*$/m);
  if (pathsIndex === -1) return { head: yamlText, blocks: new Map() };
  const head = yamlText.slice(0, pathsIndex);
  const body = yamlText.slice(pathsIndex);
  const blocks = new Map();
  const re = /^ {2}(\/[^:]+):\s*$/gm;
  const matches = [...body.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : body.length;
    blocks.set(matches[i][1], body.slice(start, end).replace(/\s+$/, ''));
  }
  return { head, blocks };
}

const routes = scanRoutes(APP_DIR);
const existing = existsSync(SPEC_PATH) ? readFileSync(SPEC_PATH, 'utf8') : null;
const { head, blocks } = existing ? splitSpec(existing) : { head: DEFAULT_HEAD, blocks: new Map() };
const documented = existing ? parseSpecPaths(existing) : new Map();

let added = 0;
let kept = 0;
const parts = [head.replace(/\s+$/, ''), 'paths:'];
for (const route of routes) {
  const known = documented.get(route.path);
  const missingMethods = route.methods.filter((m) => !known || !known.has(m.toLowerCase()));
  if (blocks.has(route.path) && missingMethods.length === 0) {
    parts.push(blocks.get(route.path));
    kept++;
    continue;
  }
  // New path, or existing path that gained methods: scaffold the missing
  // operations and append them to any preserved block.
  const scaffold = [`  ${route.path}:`];
  const methods = known ? missingMethods : route.methods;
  for (const method of methods) scaffold.push(scaffoldOperation(route, method));
  if (blocks.has(route.path)) {
    const preserved = blocks.get(route.path);
    const [pathLine, ...rest] = preserved.split('\n');
    parts.push([pathLine, ...rest, ...scaffold.slice(1)].join('\n'));
  } else {
    parts.push(scaffold.join('\n'));
  }
  added++;
}

for (const specPath of blocks.keys()) {
  if (!routes.some((r) => r.path === specPath)) {
    console.error(`[gen-openapi] WARNING: dropping stale spec entry with no route handler: ${specPath}`);
  }
}

const output = parts.join('\n') + '\n';
if (WRITE) {
  writeFileSync(SPEC_PATH, output);
}
console.log(
  `[gen-openapi] ${routes.length} routes scanned (${routes.filter((r) => r.generation === 'legacy').length} legacy, ` +
    `${routes.filter((r) => r.generation === 'v1').length} v1, ${routes.filter((r) => r.generation === 'v2').length} v2) — ` +
    `${kept} preserved, ${added} scaffolded/updated`
);
if (WRITE) console.log(`[gen-openapi] wrote ${SPEC_PATH}`);
else process.stdout.write(output);
