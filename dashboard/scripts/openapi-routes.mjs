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

/**
 * Extract, per documented `path + method`, the declared `in: query`
 * parameter names and the response status codes. Used by openapi-check.mjs
 * to compare *accuracy* (not just presence) against the route source —
 * added for #982, where every route had a spec entry but several entries
 * documented the wrong status code or the wrong query parameter name.
 *
 * Same text-based, indentation-contract parsing as parseSpecPaths: path at
 * 2 spaces, method at 4, `parameters:`/`responses:` keys at 6, list items
 * and response codes at 8, a parameter's paired `name:`/`in:` field at 10.
 * Returns Map<"method /path", { queryParams: Set<string>, statusCodes: Set<string> }>.
 */
export function parseSpecDetails(yamlText) {
  const details = new Map();
  const lines = yamlText.split('\n');
  let inPaths = false;
  let currentPath = null;
  let currentMethod = null;
  let mode = null; // 'parameters' | 'responses' | null
  let pendingName = null;
  let pendingIn = null;

  const recordFor = (path, method) => {
    if (!path || !method) return null;
    const key = `${method} ${path}`;
    if (!details.has(key)) details.set(key, { queryParams: new Set(), statusCodes: new Set() });
    return details.get(key);
  };

  const flushParam = () => {
    if (pendingName && pendingIn === 'query') {
      const rec = recordFor(currentPath, currentMethod);
      if (rec) rec.queryParams.add(pendingName);
    }
    pendingName = null;
    pendingIn = null;
  };

  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (!inPaths) continue;
    if (/^\S/.test(line)) break;

    const pathMatch = line.match(/^ {2}(\/[^:]+):\s*$/);
    if (pathMatch) {
      flushParam();
      currentPath = pathMatch[1];
      currentMethod = null;
      mode = null;
      continue;
    }
    const methodMatch = line.match(/^ {4}(get|post|put|patch|delete|head|options):\s*$/);
    if (methodMatch) {
      flushParam();
      currentMethod = methodMatch[1];
      mode = null;
      continue;
    }
    if (!currentPath || !currentMethod) continue;

    if (/^ {6}parameters:\s*$/.test(line)) {
      flushParam();
      mode = 'parameters';
      continue;
    }
    if (/^ {6}responses:\s*$/.test(line)) {
      flushParam();
      mode = 'responses';
      continue;
    }
    if (/^ {6}[a-zA-Z]/.test(line)) {
      // Any other 6-indent key (description, tags, security, ...) ends the
      // parameters/responses block.
      flushParam();
      mode = null;
      continue;
    }

    if (mode === 'parameters') {
      // A list item can start with either field: `- name: x` or `- in: query`.
      const itemStart = line.match(/^ {8}- (name|in):\s*(\S+)\s*$/);
      if (itemStart) {
        flushParam();
        if (itemStart[1] === 'name') pendingName = itemStart[2];
        else pendingIn = itemStart[2];
        continue;
      }
      const field = line.match(/^ {10}(name|in):\s*(\S+)\s*$/);
      if (field) {
        if (field[1] === 'name') pendingName = field[2];
        else pendingIn = field[2];
      }
    } else if (mode === 'responses') {
      const codeMatch = line.match(/^ {8}'?(\d{3})'?:\s*$/);
      if (codeMatch) {
        const rec = recordFor(currentPath, currentMethod);
        if (rec) rec.statusCodes.add(codeMatch[1]);
      }
    }
  }
  flushParam();
  return details;
}

/** Find the index of the `)` matching the `(` at str[openIdx]. */
function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split the (already-balanced) contents of a call's parens on top-level commas. */
function splitTopLevelArgs(str) {
  const args = [];
  let depth = 0;
  let current = '';
  let inStr = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      current += c;
      if (c === '\\') {
        current += str[++i] ?? '';
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inStr = c;
      current += c;
      continue;
    }
    if (c === '(' || c === '{' || c === '[') depth++;
    if (c === ')' || c === '}' || c === ']') depth--;
    if (c === ',' && depth === 0) {
      args.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  if (current.trim()) args.push(current);
  return args;
}

/**
 * Best-effort split of a route.ts source into per-method chunks, so status
 * codes / query params read in one exported handler aren't attributed to a
 * different one in the same file.
 */
export function splitSourceByMethod(source) {
  const re = /export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
  const marks = [];
  let m;
  while ((m = re.exec(source)) !== null) marks.push({ method: m[1], index: m.index });
  const chunks = {};
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : source.length;
    const { method } = marks[i];
    chunks[method] = (chunks[method] ? chunks[method] + '\n' : '') + source.slice(start, end);
  }
  return chunks;
}

/**
 * Status codes a handler chunk actually returns via `NextResponse.json(...)`.
 * A bare call (or an options object with no explicit `status:`) defaults to
 * 200, matching Next.js's own default — this is how the #982 watchdog bug
 * (spec said 201, code always returned the NextResponse.json default of 200)
 * would have been caught. Codes returned via a shared helper (e.g.
 * `unauthorizedResponse()`) aren't visible here and are intentionally not
 * checked — no literal to compare against, so no false positives either way.
 */
export function extractStatusCodes(sourceChunk) {
  const codes = new Set();
  const callRe = /NextResponse\.json\(/g;
  let m;
  while ((m = callRe.exec(sourceChunk)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(sourceChunk, openIdx);
    if (closeIdx === -1) continue;
    const inner = sourceChunk.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelArgs(inner);
    if (args.length >= 2) {
      const statusMatch = args[1].match(/status:\s*(\d{3})/);
      codes.add(statusMatch ? statusMatch[1] : '200');
    } else {
      codes.add('200');
    }
  }
  return codes;
}

/**
 * Query parameter names a handler chunk actually reads: direct
 * `req.nextUrl.searchParams.get('x')` / `url.searchParams.get('x')` chains,
 * plus any local alias (`const p = req.nextUrl.searchParams`) followed by
 * `p.get('x')`.
 */
export function extractQueryParams(sourceChunk) {
  const names = new Set();
  const directRe = /\.searchParams\.get\(\s*['"]([a-zA-Z0-9_]+)['"]/g;
  let m;
  while ((m = directRe.exec(sourceChunk)) !== null) names.add(m[1]);

  const aliasRe = /(?:const|let|var)\s+(\w+)\s*=\s*[^;\n]*\.searchParams\b/g;
  let am;
  while ((am = aliasRe.exec(sourceChunk)) !== null) {
    const varName = am[1];
    const callRe = new RegExp(`\\b${varName}\\.get\\(\\s*['"]([a-zA-Z0-9_]+)['"]`, 'g');
    let cm;
    while ((cm = callRe.exec(sourceChunk)) !== null) names.add(cm[1]);
  }
  return names;
}
