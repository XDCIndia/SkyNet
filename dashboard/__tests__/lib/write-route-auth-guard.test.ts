/**
 * Write-route auth guard — issue #1062.
 *
 * #1049 flagged `lib/csrf.ts:76-79` for skipping Origin/CSRF validation on
 * ANY request carrying an `Authorization: Bearer` header. That is standard
 * and correct for a pure token API — a browser never attaches an
 * `Authorization` header on its own, so there is no ambient credential for
 * CSRF to protect. The code says so explicitly:
 *
 *   // The route's own authenticateRequest() still validates the Bearer value.
 *
 * That comment is an invariant across every state-changing route in the
 * repo, and until this guard, NOTHING enforced it — it was just a comment.
 * #1062 found the gap it was hiding: `app/api/v2/telemetry/report/route.ts`
 * accepted POST, performed two writes, and called `authenticateRequest`
 * nowhere. Any request with `Authorization: Bearer <anything>` — the value
 * was never checked — passed CSRF (because of the Bearer bypass) and then
 * hit a handler with no auth of its own. CSRF stopped being "not the only
 * lock" and became "the only lock", and CSRF is not a lock against a
 * credentialed attacker; it only stops a *browser* being tricked into
 * riding ambient cookies it does not have here.
 *
 * #1062's fix added a real `authenticateRequest(` call to that route (node-
 * scoped API key, 'metrics' permission — same trust class as the sibling
 * heartbeat/telemetry-push routes), so it no longer needs, and no longer
 * carries, an allowlist entry here. The `known-vulnerability-tracked`
 * verdict below is kept as a documented option for the future — a genuinely
 * new, deliberately-not-fixed-here gap — even though no entry currently
 * uses it.
 *
 * This test makes the invariant enforceable instead of documented. It
 * statically censuses every `route.ts`/`route.tsx` under `app/api/` that
 * exports a state-changing HTTP method (POST/PUT/PATCH/DELETE) and requires
 * each one to either:
 *   - call `authenticateRequest(` directly (the common case), or
 *   - be listed in WRITE_ROUTE_ALLOWLIST below with an explicit verdict and
 *     evidence for why it is safe without that call (its own timing-safe
 *     secret check, a token-in-the-URL-is-the-credential design, delegation
 *     to a wrapper that itself calls authenticateRequest, or — for exactly
 *     one entry — a documented, tracked, NOT-fixed-here vulnerability).
 *
 * Deliberately shrink-only and modeled on the two existing repo-wide-census
 * guards rather than inventing a third convention:
 *   - __tests__/lib/table-writer-guard.test.ts (verdict + note per
 *     allow-listed entry, "detection without accountability" synthetic
 *     tests proving the filter itself still catches a brand-new instance)
 *   - __tests__/integration/schema-references.integration.test.ts (seeded
 *     tolerance list so the guard ships green and immediately blocks the
 *     NEXT occurrence, not a backlog of the ones that already existed)
 *
 * Two precision traps, deliberately guarded against by dedicated tests
 * below:
 *   1. A route file's own DOC COMMENT can mention `authenticateRequest` (or
 *      quote this very comment) without the file ever calling it. Comments
 *      are stripped before matching — matching on a bare substring against
 *      raw source is exactly how a removed auth check can hide behind
 *      leftover prose that still says "this is authenticated".
 *   2. The match must be a CALL (`authenticateRequest(`), not a mention —
 *      an import statement or a type reference is not an authorization
 *      check.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DASHBOARD_ROOT = path.resolve(__dirname, '..', '..');
const API_ROOT = path.join(DASHBOARD_ROOT, 'app', 'api');

const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
type WriteMethod = (typeof WRITE_METHODS)[number];

interface RouteScanResult {
  /** Path relative to the dashboard root, e.g. "app/api/v1/nodes/route.ts". */
  relPath: string;
  methods: WriteMethod[];
  /** True iff the file contains a genuine `authenticateRequest(` CALL outside comments. */
  hasAuthCall: boolean;
  /**
   * #1089: write handlers (POST/PUT/PATCH/DELETE, incl. postHandler-style
   * wrapped ones) that call authenticateRequest() but never gate on a
   * permission, node binding or admin check — i.e. accept ANY valid key, and
   * POST /api/v1/nodes/register mints one for anonymous callers.
   */
  unguardedHandlers: string[];
}

/**
 * Strip `/* ... *&#47;` block comments and `// ...` line comments from a
 * source string before it is matched against for an auth call.
 *
 * Not a full parser — it tracks single/double/backtick-string state per
 * line to avoid treating a `//` inside a string (e.g. a `https://` URL) as
 * the start of a comment, which is the only case in this codebase's route
 * files that would otherwise cause a false strip. It does not need to
 * handle every pathological JS edge case, only to stop a comment from
 * masquerading as code — see the two dedicated tests below proving both
 * failure directions (a comment-only mention is NOT a call; a real call
 * inside a template literal or after a URL-bearing comment on the same
 * logical construct IS still detected).
 */
function stripComments(src: string): string {
  let out = src.replace(/\/\*[\s\S]*?\*\//g, '');
  out = out
    .split('\n')
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      let inTemplate = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '\\') {
          i++; // skip escaped char
          continue;
        }
        if (c === "'" && !inDouble && !inTemplate) inSingle = !inSingle;
        else if (c === '"' && !inSingle && !inTemplate) inDouble = !inDouble;
        else if (c === '`' && !inSingle && !inDouble) inTemplate = !inTemplate;
        else if (c === '/' && line[i + 1] === '/' && !inSingle && !inDouble && !inTemplate) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
  return out;
}

const EXPORTED_FN_RE = /export\s+(?:async\s+)?function\s+(POST|PUT|PATCH|DELETE)\b/g;
const EXPORTED_CONST_RE = /export\s+const\s+(POST|PUT|PATCH|DELETE)\s*[:=]/g;
/** A CALL, not a bare mention — `authenticateRequest` alone (e.g. in an
 * import or a doc comment) must never satisfy this. */
const AUTH_CALL_RE = /\bauthenticateRequest\s*\(/;

/** A permission/identity gate: requirePermission/hasPermission/admin helpers, a node-id binding, or an inline '*' check. */
const GUARD_RE =
  /\b(?:requirePermission|hasPermission|requireAdmin|checkAdminAuth)\s*\(|\bauth\.nodeId\b|\bauth\.permissions\??\.includes\(/;
const WRITE_HANDLER_NAME_RE = /^(?:POST|PUT|PATCH|DELETE|post|put|patch|delete)/;

/** Split at top-level `function X` / `const X =` and report write-named chunks with an auth call but no guard. */
function findUnguardedHandlers(stripped: string): string[] {
  const chunks: Array<{ name: string; body: string }> = [];
  let cur: { name: string; body: string } | null = null;
  for (const line of stripped.split('\n')) {
    const m =
      line.match(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/) ||
      line.match(/^(?:export\s+)?const\s+(\w+)\s*=/);
    if (m) {
      const next = { name: m[1] ?? '', body: '' };
      chunks.push(next);
      cur = next;
    }
    if (cur) cur.body += line + '\n';
  }
  return chunks
    .filter((c) => WRITE_HANDLER_NAME_RE.test(c.name) && AUTH_CALL_RE.test(c.body) && !GUARD_RE.test(c.body))
    .map((c) => c.name);
}

function scanSource(src: string): { methods: WriteMethod[]; hasAuthCall: boolean; unguardedHandlers: string[] } {
  const stripped = stripComments(src);
  const methods = new Set<WriteMethod>();
  let m: RegExpExecArray | null;
  const fnRe = new RegExp(EXPORTED_FN_RE.source, 'g');
  const constRe = new RegExp(EXPORTED_CONST_RE.source, 'g');
  while ((m = fnRe.exec(stripped))) methods.add(m[1] as WriteMethod);
  while ((m = constRe.exec(stripped))) methods.add(m[1] as WriteMethod);
  return {
    methods: [...methods],
    hasAuthCall: AUTH_CALL_RE.test(stripped),
    unguardedHandlers: findUnguardedHandlers(stripped),
  };
}

function walkRouteFiles(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRouteFiles(full, out);
    } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
      out.push(full);
    }
  }
}

function scanWriteRoutes(): RouteScanResult[] {
  const files: string[] = [];
  walkRouteFiles(API_ROOT, files);

  const results: RouteScanResult[] = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const { methods, hasAuthCall, unguardedHandlers } = scanSource(src);
    if (methods.length === 0) continue; // not a write route at all
    results.push({
      relPath: path.relative(DASHBOARD_ROOT, file).split(path.sep).join('/'),
      methods,
      hasAuthCall,
      unguardedHandlers,
    });
  }
  return results;
}

interface AllowlistEntry {
  relPath: string;
  /**
   * 'own-auth-mechanism': the route enforces its own credential check
   *   (a timing-safe comparison against a dedicated secret env var — cron
   *   secret, admin key, webhook secret, node-scoped API key) instead of
   *   calling the shared authenticateRequest().
   * 'delegates-to-authenticate-request': the route calls a wrapper
   *   (authenticateIngest, lib/ingest/request-guard.ts) that itself calls
   *   authenticateRequest() — verified by reading the wrapper, not assumed.
   * 'intentionally-public-token-in-request': the unguessable token carried
   *   in the URL path or query string (never a static, shared secret) IS
   *   the credential, the same model as healthchecks.io / unsubscribe
   *   links. No separate Authorization/API-key layer is meant to exist.
   * 'known-vulnerability-tracked': a genuine gap. Not fixed by this guard
   *   or this PR — tracked in the referenced issue, added here specifically
   *   so this test ships green and immediately blocks a SEVENTH unguarded
   *   write route from landing unnoticed the same way this one did.
   */
  verdict:
    | 'own-auth-mechanism'
    | 'delegates-to-authenticate-request'
    | 'intentionally-public-token-in-request'
    | 'known-vulnerability-tracked';
  note: string;
}

// Seeded with every write-route file that does not call authenticateRequest(
// directly, as of this guard's introduction (#1062) — 25 files out of 151
// write-route files repo-wide at seeding time. Shrink-only: an entry should
// only ever be removed (route gained real auth, or a wrapper the scanner
// should also recognize was added), never added to silence a NEW violation.
// A genuinely new public-by-design route needs its own reviewed entry with a
// real verdict and note, not a rubber stamp.
//
// #1062's own fix (app/api/v2/telemetry/report/route.ts gaining a real
// authenticateRequest() call) removed one entry — down to 24 — proving the
// shrink-only shape works: the entry is gone, not left behind as cover.
const WRITE_ROUTE_ALLOWLIST: AllowlistEntry[] = [
  {
    relPath: 'app/api/cron/cleanup/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Fail-closed timing-safe compare against CRON_SECRET (refuses to run if unset, #536).',
  },
  {
    relPath: 'app/api/cron/validator-performance/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536, #1074).',
  },
  {
    relPath: 'app/api/cron/client-version-snapshot/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/decentralization-snapshot/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/developer-activity/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/export-snapshots/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/heartbeat-check/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/ingest-audit/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/mempool/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#492/#536).',
  },
  {
    relPath: 'app/api/cron/metric-retention/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/network-economics/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/peer-fundamentals/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/sanctions-screening/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/cron/sla-check/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Same CRON_SECRET timing-safe pattern as app/api/cron/cleanup/route.ts (#536).',
  },
  {
    relPath: 'app/api/admin/retention/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Fail-closed timing-safe compare against ADMIN_API_KEY via the local keyMatches() helper.',
  },
  {
    relPath: 'app/api/v1/maintenance/cleanup/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Own fail-closed timing-safe secret compare (mirrored by app/api/v2/chatops/webhook/route.ts, #977).',
  },
  {
    relPath: 'app/api/v2/chatops/webhook/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Fail-closed timing-safe compare against TELEGRAM_WEBHOOK_SECRET (#977). Also fixed the info-disclosure this same PR verified for #1051 — no longer echoes error.message.',
  },
  {
    relPath: 'app/api/v2/nodes/[id]/actions/route.ts',
    verdict: 'own-auth-mechanism',
    note: 'Own timing-safe compare against a node-scoped API key, not the shared authenticateRequest() path.',
  },
  {
    relPath: 'app/api/v2/telemetry/otlp/v1/metrics/route.ts',
    verdict: 'delegates-to-authenticate-request',
    note: 'Calls authenticateIngest() (lib/ingest/request-guard.ts), which calls authenticateRequest() internally — verified by reading the wrapper, not assumed.',
  },
  {
    relPath: 'app/api/v2/telemetry/prom/write/route.ts',
    verdict: 'delegates-to-authenticate-request',
    note: 'Same authenticateIngest() wrapper as the OTLP endpoint above; identical auth/node-binding/quota path per its own doc comment.',
  },
  {
    relPath: 'app/api/v1/heartbeat/[token]/route.ts',
    verdict: 'intentionally-public-token-in-request',
    note: '256-bit token in the URL path IS the credential (dead-man\'s-switch model, same as healthchecks.io, #694). Unknown/malformed tokens both 404; never reveals existence.',
  },
  {
    relPath: 'app/api/v1/status/subscribe/route.ts',
    verdict: 'intentionally-public-token-in-request',
    note: 'Public by design, same precedent as GET /api/v1/status (#642); response never discloses whether the target was already subscribed.',
  },
  {
    relPath: 'app/api/v1/status/unsubscribe/route.ts',
    verdict: 'intentionally-public-token-in-request',
    note: 'Long-lived capability token in the query string IS the credential (#642); idempotent by design.',
  },
  {
    relPath: 'app/api/v1/status/verify/route.ts',
    verdict: 'intentionally-public-token-in-request',
    note: 'Single-use verification token in the query string IS the credential (#642).',
  },
  {
    relPath: 'app/api/v1/nodes/identify/route.ts',
    verdict: 'intentionally-public-token-in-request',
    note:
      'Agent self-registration/recovery endpoint — by definition the caller has no API key yet (this route MINTS one). Documented at lib/csrf.ts CSRF_EXEMPT_PATHS (#304) and gated by its own IP/fingerprint matching plus hostValidationError() SSRF guard. Owned by a concurrent fix for #1050/#1048 — not edited by this change.',
  },
];

const ALLOWLIST_BY_PATH = new Map(WRITE_ROUTE_ALLOWLIST.map((e) => [e.relPath, e]));

/** The actual filter the real guard test below applies against live results. */
function findUnauthorizedWriteRoutes(
  results: RouteScanResult[],
  allowlist: Map<string, AllowlistEntry>
): RouteScanResult[] {
  return results.filter((r) => !r.hasAuthCall && !allowlist.has(r.relPath));
}

describe('write-route auth guard (#1049, #1062)', () => {
  const results = scanWriteRoutes();

  it('sanity check: the scanner finds a substantial number of write routes (catches a broken/empty scan)', () => {
    // 151 write-route files as of #1062's audit. A generous lower bound so
    // this does not need updating on every unrelated new route, while still
    // failing hard if the scanner silently returns ~0 (e.g. a bad API_ROOT
    // path after a directory rename).
    expect(results.length).toBeGreaterThan(100);
  });

  it('confirms #1062 is fixed: app/api/v2/telemetry/report/route.ts now has a genuine authenticateRequest() call (sanity check on the scanner itself)', () => {
    const telemetry = results.find((r) => r.relPath === 'app/api/v2/telemetry/report/route.ts');
    expect(telemetry).toBeDefined();
    expect(telemetry!.hasAuthCall).toBe(true);
  });

  it('finds a route with a genuine authenticateRequest() call and does not flag it (sanity check)', () => {
    const authed = results.find((r) => r.hasAuthCall);
    expect(authed).toBeDefined();
  });

  it('every write route either calls authenticateRequest() or is an explicit, justified allowlist entry', () => {
    const unauthorized = findUnauthorizedWriteRoutes(results, ALLOWLIST_BY_PATH);
    if (unauthorized.length > 0) {
      const detail = unauthorized
        .map((r) => `  - ${r.relPath} (${r.methods.join(',')})`)
        .join('\n');
      throw new Error(
        `Found write route(s) (POST/PUT/PATCH/DELETE) with no authenticateRequest() call and no ` +
          `allowlist entry — this is the exact #1062 shape (CSRF's Bearer bypass is the ONLY gate, ` +
          `and CSRF is not authentication):\n${detail}\n\n` +
          `Either add a real auth check, or add a reviewed WRITE_ROUTE_ALLOWLIST entry with a verdict ` +
          `and evidence. Do not add an entry just to silence this test.`
      );
    }
  });

  it('does not let the allowlist silently grow beyond the 25 justified entries', () => {
    // Shrink-only: #1062 fixed app/api/v2/telemetry/report (removed its
    // entry, count dropped 25 -> 24) instead of leaving it here as
    // permanent cover. A future PR that tries to add a new entry to hide a
    // new violation gets a nudge to open an issue and justify it here, the
    // same way KNOWN_PRE_EXISTING_GAPS works in table-writer-guard.
    // 24 -> 25: #1074 added app/api/cron/validator-performance, which uses
    // the same CRON_SECRET timing-safe gate as the other cron routes.
    expect(WRITE_ROUTE_ALLOWLIST.length).toBe(25);
  });

  it('every allowlist entry corresponds to a real write-route file the scanner actually saw', () => {
    const seen = new Set(results.map((r) => r.relPath));
    for (const entry of WRITE_ROUTE_ALLOWLIST) {
      expect(seen.has(entry.relPath), `stale allowlist entry: ${entry.relPath} was not found by the scanner`).toBe(true);
    }
  });

  it('every allowlist entry still lacks a direct authenticateRequest() call (stale entries must be removed, not left as dead weight)', () => {
    for (const entry of WRITE_ROUTE_ALLOWLIST) {
      const r = results.find((x) => x.relPath === entry.relPath);
      expect(r?.hasAuthCall, `${entry.relPath} now calls authenticateRequest() directly — remove its allowlist entry`).toBe(false);
    }
  });

  it('no known-vulnerability-tracked entries remain — #1062 was fixed, not allow-listed', () => {
    // Before this fix, app/api/v2/telemetry/report/route.ts was the one
    // 'known-vulnerability-tracked' entry, seeded so this guard shipped
    // green while the gap was still open. It is fixed now, so the verdict
    // must have zero users — an entry surviving here after the fix would be
    // a lie about the route's actual state.
    const knownVulns = WRITE_ROUTE_ALLOWLIST.filter((e) => e.verdict === 'known-vulnerability-tracked');
    expect(knownVulns).toEqual([]);
  });

  it('no allowlist entry has an empty or placeholder note', () => {
    for (const entry of WRITE_ROUTE_ALLOWLIST) {
      expect(entry.note.trim().length).toBeGreaterThan(20);
    }
  });

  it('no duplicate allowlist entries', () => {
    const paths = WRITE_ROUTE_ALLOWLIST.map((e) => e.relPath);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('write-route permission guard (#1089)', () => {
  const results = scanWriteRoutes();

  it('every write handler that authenticates also gates on a permission, node binding or admin check', () => {
    const bad = results.filter((r) => r.unguardedHandlers.length > 0);
    if (bad.length > 0) {
      throw new Error(
        `Write handler(s) accept ANY valid API key (authenticateRequest().valid only). POST /api/v1/nodes/register ` +
          `mints a key for anonymous callers, so "valid" proves nothing:\n` +
          bad.map((r) => `  - ${r.relPath}: ${r.unguardedHandlers.join(', ')}`).join('\n') +
          `\n\nAdd requirePermission(auth, 'admin') (operator action), a named permission, or an auth.nodeId ` +
          `comparison (node-scoped), from lib/auth.ts.`
      );
    }
  });

  it('flags a synthetic handler that checks auth.valid only, and accepts guarded ones', () => {
    // The chunker keys on column-0 declarations (as in real route files), so strip the template's common indent.
    const scan = (src: string) => scanSource(src.replace(/^ {6}/gm, ''));
    const bare = scan(`
      export async function POST(req: Request) {
        const auth = await authenticateRequest(req);
        if (!auth.valid) return unauthorizedResponse();
        return ok();
      }`);
    expect(bare.unguardedHandlers).toEqual(['POST']);
    const guarded = scan(`
      async function postHandler(req: Request) {
        const auth = await authenticateRequest(req);
        if (!auth.valid) return unauthorizedResponse();
        const denied = requirePermission(auth, 'admin');
        if (denied) return denied;
      }
      async function getHandler(req: Request) { await authenticateRequest(req); }
      export const POST = wrap(postHandler);`);
    expect(guarded.unguardedHandlers).toEqual([]);
    // A mention in a comment is not a guard.
    const commented = scan(`
      export async function DELETE(req: Request) {
        // TODO requirePermission(auth, 'admin')
        const auth = await authenticateRequest(req);
        return ok();
      }`);
    expect(commented.unguardedHandlers).toEqual(['DELETE']);
  });
});

describe('write-route auth guard — comment-stripping precision (avoids two known false-negative traps)', () => {
  it('TRAP 1: a doc comment mentioning authenticateRequest must NOT count as a real call', () => {
    const src = `
      /**
       * This route is authenticated via authenticateRequest(req) — see lib/auth.ts.
       */
      export async function POST(req: Request) {
        return new Response('ok');
      }
    `;
    const { methods, hasAuthCall } = scanSource(src);
    expect(methods).toEqual(['POST']);
    // Prove the trap is real: a naive substring check would get this wrong.
    expect(src.includes('authenticateRequest(')).toBe(true); // the naive check would pass...
    expect(hasAuthCall).toBe(false); // ...but the comment-stripped scanner correctly does not.
  });

  it('TRAP 1b: a line comment (not just a block comment) mentioning the call must NOT count either', () => {
    const src = `
      export async function DELETE(req: Request) {
        // TODO: call authenticateRequest(req) here once the ticket lands
        return new Response('ok');
      }
    `;
    const { hasAuthCall } = scanSource(src);
    expect(src.includes('authenticateRequest(')).toBe(true);
    expect(hasAuthCall).toBe(false);
  });

  it('TRAP 2: importing or referencing the identifier without calling it must NOT count', () => {
    const src = `
      import { authenticateRequest } from '@/lib/auth';
      export async function PUT(req: Request) {
        return new Response('ok');
      }
    `;
    const { hasAuthCall } = scanSource(src);
    expect(hasAuthCall).toBe(false);
  });

  it('a genuine call is still detected after stripping an unrelated comment on an earlier line', () => {
    const src = `
      // See https://example.com/docs for the request shape
      import { authenticateRequest } from '@/lib/auth';
      export async function POST(req: Request) {
        const auth = await authenticateRequest(req);
        if (!auth.valid) return new Response('no', { status: 401 });
        return new Response('ok');
      }
    `;
    const { hasAuthCall } = scanSource(src);
    expect(hasAuthCall).toBe(true);
  });

  it('a genuine call inside a template literal string is not confused by an inline "//" URL on the same line', () => {
    const src = `
      export async function POST(req: Request) {
        const auth = await authenticateRequest(req); // see https://example.com/two-slashes-here
        return new Response(auth.valid ? 'ok' : 'no');
      }
    `;
    const { hasAuthCall } = scanSource(src);
    expect(hasAuthCall).toBe(true);
  });
});

describe('write-route auth guard — detection without accountability (synthetic, independent of live repo state)', () => {
  // Mirrors __tests__/lib/table-writer-guard.test.ts's synthetic section:
  // the real guard test above runs against the live repo and could pass
  // today for the wrong reason (e.g. an accidentally-empty scan). These
  // tests exercise the same filter against constructed input so a
  // genuinely new unauthorized write route is provably still caught,
  // independent of what is really in the repo right now.

  function result(relPath: string, hasAuthCall: boolean, methods: WriteMethod[] = ['POST']): RouteScanResult {
    return { relPath, methods, hasAuthCall, unguardedHandlers: [] };
  }

  it('flags a brand-new write route with no auth call and no allowlist entry', () => {
    const synthetic = [result('app/api/v1/brand-new-thing/route.ts', false)];
    const unauthorized = findUnauthorizedWriteRoutes(synthetic, new Map());
    expect(unauthorized.map((r) => r.relPath)).toContain('app/api/v1/brand-new-thing/route.ts');
  });

  it('does not flag a brand-new write route that does call authenticateRequest', () => {
    const synthetic = [result('app/api/v1/brand-new-thing/route.ts', true)];
    const unauthorized = findUnauthorizedWriteRoutes(synthetic, new Map());
    expect(unauthorized).toEqual([]);
  });

  it('an existing allowlist entry never silences an unrelated new violation', () => {
    const synthetic = [
      result('app/api/cron/cleanup/route.ts', false), // already allow-listed
      result('app/api/v1/another-new-thing/route.ts', false), // not allow-listed
    ];
    const unauthorized = findUnauthorizedWriteRoutes(synthetic, ALLOWLIST_BY_PATH);
    expect(unauthorized.map((r) => r.relPath)).not.toContain('app/api/cron/cleanup/route.ts');
    expect(unauthorized.map((r) => r.relPath)).toContain('app/api/v1/another-new-thing/route.ts');
  });
});
