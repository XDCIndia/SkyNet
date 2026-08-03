import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// #891 was closed as not-worth-building: RBAC is a fully-built consumer with no
// producer. `issueSessionToken()` has zero callers, so no session can be minted,
// so `verifySessionToken()` never returns non-null and every request falls
// through to the env API_KEYS path in lib/auth.ts — where keys carry ['*'].
//
// Closing that issue left a trap: six admin routes and a complete rbac schema
// that read like a working permission system. #891's close therefore added
// INERT banners to lib/rbac.ts and all six routes.
//
// This test exists because a comment is only true until someone changes the
// code. Two directions matter:
//
//   1. If someone DOES wire a session issuer, the banners become false and
//      actively misleading — worse than no banner. This fails and says so.
//   2. If someone removes a banner while the module is still inert, the trap
//      returns silently.
//
// So the test pins the *relationship* between the code and its documentation,
// not either one alone.

const DASHBOARD = path.resolve(__dirname, '../..');

const RBAC_ROUTES = [
  'app/api/v1/rbac/assignments/route.ts',
  'app/api/v1/rbac/audit/route.ts',
  'app/api/v1/rbac/organizations/route.ts',
  'app/api/v1/rbac/roles/route.ts',
  'app/api/v1/rbac/users/route.ts',
  'app/api/v1/rbac/sso/providers/route.ts',
];

/** Every .ts/.tsx under app/, lib/, services/ — the request-path source tree. */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.next') continue;
        walk(p);
      } else if (/\.(ts|tsx)$/.test(e.name)) {
        out.push(p);
      }
    }
  };
  for (const d of ['app', 'lib', 'services']) walk(path.join(DASHBOARD, d));
  return out;
}

/**
 * Call sites of `issueSessionToken`, excluding its own definition and comments.
 * A bare grep would match the doc comments in lib/auth.ts and lib/rbac.ts that
 * discuss it — which is exactly how one might "discover" a caller that is only
 * ever prose.
 */
function issuerCallSites(): string[] {
  const hits: string[] = [];
  for (const f of sourceFiles()) {
    const rel = path.relative(DASHBOARD, f);
    if (rel === 'lib/rbac.ts') continue; // the definition itself
    const src = fs.readFileSync(f, 'utf-8');
    for (const rawLine of src.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('*') || line.startsWith('//') || line.startsWith('/*')) continue;
      // A call or an import, not a mention.
      if (/\bissueSessionToken\s*\(/.test(line) || /\bissueSessionToken\b\s*[,}]/.test(line)) {
        hits.push(`${rel}: ${line.slice(0, 90)}`);
      }
    }
  }
  return hits;
}

describe('#891: RBAC is inert, and says so', () => {
  it('issueSessionToken() still has no call sites outside its own definition', () => {
    const callers = issuerCallSites();
    expect(
      callers,
      `issueSessionToken() now HAS callers — RBAC may no longer be inert:\n${callers.join('\n')}\n\n` +
        `If a real session issuer was wired, the INERT banners in lib/rbac.ts and ` +
        `app/api/v1/rbac/*/route.ts are now FALSE and must be removed — a stale ` +
        `"this does nothing" comment on a live auth path is worse than none. Reopen #891.`
    ).toEqual([]);
  });

  it('lib/rbac.ts carries the INERT banner while that remains true', () => {
    const src = fs.readFileSync(path.join(DASHBOARD, 'lib/rbac.ts'), 'utf-8');
    expect(src).toContain('INERT IN PRODUCTION');
    expect(src).toContain('zero callers');
    // The banner must name what IS enforcing access, or a reader is left
    // knowing only what does not work.
    expect(src).toContain('lib/auth.ts');
  });

  it.each(RBAC_ROUTES)('%s carries the INERT banner', (rel) => {
    const src = fs.readFileSync(path.join(DASHBOARD, rel), 'utf-8');
    expect(src).toContain('⚠️ INERT');
    expect(src).toContain('#891');
  });

  it('all six RBAC routes are still authenticated AND admin-gated', () => {
    // The reason #891 is "unfinished feature" rather than "vulnerability". If a
    // future edit drops the admin gate, the inertness argument collapses:
    // unauthenticated writes to org/role state would matter even if no session
    // can be minted from it.
    // Comment lines must be stripped first. My initial version used a plain
    // src.includes() and it PASSED when I deliberately removed the admin gate —
    // because the INERT banner this very PR adds contains the words
    // `hasPermission` and `lib/auth.ts`, so the check was matching its own
    // documentation. A guard that reads the comment instead of the code is
    // worse than absent: it reports safety it never verified.
    const codeOnly = (src: string) =>
      src
        .split('\n')
        .filter((l) => {
          const t = l.trim();
          return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
        })
        .join('\n');

    const ungated: string[] = [];
    for (const rel of RBAC_ROUTES) {
      const code = codeOnly(fs.readFileSync(path.join(DASHBOARD, rel), 'utf-8'));
      const authed = /\bauthenticateRequest\s*\(/.test(code);
      const admin = /\bhasPermission\s*\(/.test(code) || /\bforbiddenResponse\s*\(/.test(code);
      if (!authed || !admin) ungated.push(`${rel} (auth=${authed}, admin=${admin})`);
    }
    expect(
      ungated,
      `RBAC routes lost their auth/admin gate — #891's "not a vulnerability" ` +
        `conclusion no longer holds:\n${ungated.join('\n')}`
    ).toEqual([]);
  });
});
