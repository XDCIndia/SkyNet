#!/usr/bin/env node
/**
 * openapi-routes.mjs
 *
 * Shared route/spec discovery helpers for the OpenAPI tooling
 * (gen-openapi.mjs, openapi-check.mjs). No external dependencies —
 * the spec is parsed as text because this repo does not vendor a YAML
 * library and the spec format is fully under our control.
 *
 * Route discovery walks `app/api/**\/route.ts` and derives:
 *   - path:      `/api/v1/nodes/{id}` (Next.js `[id]` -> `{id}`,
 *                catch-all `[[...path]]` -> `{path}`)
 *   - methods:   exported HTTP handlers (GET, POST, ...)
 *   - generation: `v2` | `v1` | `legacy` (unversioned /api/*)
 *   - secured:   heuristic — true when the handler source references a
 *                known auth pattern (authenticateRequest, CRON_SECRET, ...)
 */

import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

const AUTH_PATTERN =
  /authenticateRequest|requireAuth|verifyApiKey|CRON_SECRET|INTERNAL_SECRET|isAuthorized/;

/** Recursively collect route.ts files under dir. */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry === 'route.ts') out.push(full);
  }
  return out;
}

/** Convert a Next.js route directory to an OpenAPI path. */
export function routeDirToPath(appDir, routeFile) {
  const dir = relative(appDir, routeFile).replace(/\/route\.ts$/, '');
  const segments = dir.split('/').filter(Boolean).map((seg) => {
    const catchAll = seg.match(/^\[\[?\.\.\.([^\]]+)\]\]?$/); // [...x] or [[...x]]
    if (catchAll) return `{${catchAll[1]}}`;
    const param = seg.match(/^\[([^\]]+)\]$/);
    if (param) return `{${param[1]}}`;
    return seg;
  });
  return '/api/' + segments.join('/');
}

/** v2 > v1 > legacy (unversioned). */
export function generationOf(path) {
  if (path.startsWith('/api/v2/')) return 'v2';
  if (path.startsWith('/api/v1/')) return 'v1';
  return 'legacy';
}

/**
 * Scan an app/api directory for route handlers.
 * Returns [{ path, methods, generation, secured, file }] sorted by path.
 */
export function scanRoutes(appDir) {
  return walk(appDir)
    .map((file) => {
      const source = readFileSync(file, 'utf8');
      const methods = [];
      const re = /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
      let m;
      while ((m = re.exec(source)) !== null) methods.push(m[1]);
      const path = routeDirToPath(appDir, file);
      return {
        path,
        methods: [...new Set(methods)].sort(),
        generation: generationOf(path),
        secured: AUTH_PATTERN.test(source),
        file,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Extract documented paths + methods from openapi.yaml text.
 * Relies on the repo's formatting contract: `paths:` at column 0, each
 * path key indented 2 spaces, each method key indented 4 spaces.
 * Returns Map<path, Set<lowercase method>>.
 */
export function parseSpecPaths(yamlText) {
  const paths = new Map();
  const lines = yamlText.split('\n');
  let inPaths = false;
  let current = null;
  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (!inPaths) continue;
    if (/^\S/.test(line)) break; // next top-level section ends paths:
    const pathMatch = line.match(/^ {2}(\/[^:]+):\s*$/);
    if (pathMatch) {
      current = pathMatch[1];
      if (!paths.has(current)) paths.set(current, new Set());
      continue;
    }
    const methodMatch = line.match(/^ {4}(get|post|put|patch|delete|head|options):\s*$/);
    if (methodMatch && current) paths.get(current).add(methodMatch[1]);
  }
  return paths;
}
