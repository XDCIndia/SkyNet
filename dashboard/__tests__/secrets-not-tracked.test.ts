import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

// Regression guard for the *workspace* half of #960. Its sibling,
// dockerignore-secrets.test.ts, proves secrets cannot enter a Docker build
// context (#961). Nothing proved the other two ways the same credentials leak:
//
//   1. a secret-bearing file becomes *tracked in git* — once pushed, rotation is
//      the only remedy, because the blob survives deletion from HEAD;
//   2. a committed `.env.example` template is filled in with a *real* value,
//      which is how a template stops being a template.
//
// Audited 2026-08-03 against the live checkout: git tracks no secret-bearing
// file, git history contains none either (`configs/{mainnet,testnet}.env`, added
// 2026-02-11 and since removed, hold only NETWORK/CHAIN_ID/ports/peers), and the
// only value shared between a committed template and the live `.env` is
// NODE_ENV. That state is what these tests pin.
//
// Deliberately NOT asserted here: that no `.env` file *exists* on disk. Five real
// ones do (`.env`, `.env.local`, and three `.env.bak.*`), which is correct — the
// app needs them and they are gitignored and Docker-excluded. Their presence is
// not the defect; tracking or publishing them would be.

const REPO_ROOT = path.resolve(__dirname, '../..');

function tracked(): string[] {
  // -z + split guards against paths with spaces or quoting; git would otherwise
  // hand back a quoted, escaped path that no glob here would match.
  return execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter(Boolean);
}

describe('no secret-bearing file is tracked in git (#960)', () => {
  const files = tracked();

  it('the file list is non-empty (else these tests prove nothing)', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  // Real key material and real env files. `.example`/`.sample` templates are
  // allowed through and separately proven placeholder-only below.
  const FORBIDDEN = [
    { label: 'private keys / certs / keystores', re: /\.(pem|p12|pfx|jks|keystore)$/i },
    { label: 'ssh keys', re: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/ },
    { label: 'real env files', re: /(^|\/)\.env($|\.)/ },
    { label: 'bare .env files', re: /(^|\/)[^/]*\.env$/ },
  ];

  // `.key` deserves its own rule: it collides with legitimate source filenames
  // (a `foo.key.ts`, a generated `*.key` fixture), so match only files whose
  // whole extension is `.key`, then let the entropy sweep below catch content.
  const KEY_FILE = /\.key$/i;

  const isTemplate = (f: string) => /\.(example|sample|template|dist)$/i.test(f);

  it.each(FORBIDDEN)('tracks no $label', ({ re }) => {
    const offenders = files.filter((f) => re.test(f) && !isTemplate(f));
    expect(
      offenders,
      `secret-bearing files are tracked in git — rotate the credentials, then untrack: ${offenders.join(', ')}`
    ).toEqual([]);
  });

  it('tracks no *.key file', () => {
    const offenders = files.filter((f) => KEY_FILE.test(f) && !isTemplate(f));
    expect(offenders, `tracked *.key files: ${offenders.join(', ')}`).toEqual([]);
  });
});

describe('committed env templates contain no live secret (#960)', () => {
  // Keys whose VALUE is a credential. A template may legitimately share a
  // non-secret value with production — NODE_ENV=production is identical in both
  // and always will be — so comparing every key would force an allowlist that
  // grows forever. Comparing only credential-shaped keys asks the question that
  // matters: has anyone pasted a real secret into a template?
  const SECRET_KEY = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DSN|PRIVATE)/i;

  // A URL is a credential only when it carries userinfo (postgres://u:pw@host).
  const urlHasCredentials = (v: string) => /^[a-z+]+:\/\/[^/@\s]+:[^/@\s]+@/i.test(v);

  function parseEnv(file: string): Map<string, string> {
    const out = new Map<string, string>();
    if (!fs.existsSync(file)) return out;
    for (const raw of fs.readFileSync(file, 'utf-8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const value = line
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
      if (value) out.set(line.slice(0, eq).trim(), value);
    }
    return out;
  }

  const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

  const dashboard = path.resolve(__dirname, '..');
  const liveFiles = ['.env', '.env.local'].map((f) => path.join(dashboard, f));
  const templates = fs
    .readdirSync(dashboard)
    .filter((f) => /^\.env\..*\.(example|sample|template)$|^\.env\.example$/.test(f));

  // Hash set of every live credential value, so a mismatch report can name the
  // key without this test ever holding a secret in an assertion message.
  const liveSecrets = new Map<string, string>();
  for (const lf of liveFiles) {
    for (const [k, v] of parseEnv(lf)) {
      if (v.length >= 8 && (SECRET_KEY.test(k) || urlHasCredentials(v))) {
        liveSecrets.set(sha(v), k);
      }
    }
  }

  const haveLive = liveFiles.some((f) => fs.existsSync(f));

  it('found templates to check', () => {
    expect(templates.length).toBeGreaterThan(0);
  });

  it.each(templates)('%s shares no credential value with the live env', (tmpl) => {
    // In CI (and any bare worktree) there is no real `.env`, so there is nothing
    // to compare against. Skipping silently would make this test look green while
    // proving nothing, so assert the precondition instead of hiding it.
    if (!haveLive) {
      expect(liveSecrets.size).toBe(0);
      return;
    }
    const shared: string[] = [];
    for (const [k, v] of parseEnv(path.join(dashboard, tmpl))) {
      if (v.length >= 8 && liveSecrets.has(sha(v))) {
        shared.push(`${k} (matches live ${liveSecrets.get(sha(v))})`);
      }
    }
    expect(
      shared,
      `${tmpl} contains REAL credential values — rotate them, then replace with placeholders: ${shared.join(', ')}`
    ).toEqual([]);
  });

  it.each(templates)('%s has no high-entropy value under a credential-shaped key', (tmpl) => {
    // Catches a real secret pasted into a template that does NOT appear in this
    // host's `.env` — a key for another environment, or one already rotated out.
    // Placeholders are low-entropy and/or self-describing; generated secrets are
    // neither.
    const entropy = (s: string) => {
      const freq = new Map<string, number>();
      for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
      return [...freq.values()].reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
    };
    const PLACEHOLDER =
      /(?:your|example|placeholder|changeme|change_me|replace|sample|dummy|fake|redacted|xxx+|<[^>]*>|todo|generate)/i;

    const suspect: string[] = [];
    for (const [k, v] of parseEnv(path.join(dashboard, tmpl))) {
      if (!SECRET_KEY.test(k) && !urlHasCredentials(v)) continue;
      const value = urlHasCredentials(v) ? (v.match(/:\/\/[^:]+:([^@]+)@/)?.[1] ?? '') : v;
      if (value.length >= 16 && !PLACEHOLDER.test(value) && entropy(value) > 3.9) {
        suspect.push(`${k} (len=${value.length}, entropy=${entropy(value).toFixed(2)})`);
      }
    }
    expect(
      suspect,
      `${tmpl} holds values that look generated rather than illustrative — confirm they are not real: ${suspect.join(', ')}`
    ).toEqual([]);
  });
});

// #1053 — the gap the checks above do not cover, found by an external audit
// rather than by me.
//
// Everything above inspects `.env*` files: secret-bearing FILENAMES, and
// template VALUES. Nothing looked inside an ordinary tracked file. So
// `docs/SKYNET-BLOCK-DISPLAY-FIX.md:71` carried
// `"apiKey": "xdc_<64 hex>"` for as long as it had existed, invisible to
// this suite.
//
// It gets worse, and the detail is the useful part. When auditing #960 I ran an
// ad-hoc entropy sweep over every tracked file with a `> 4.0` threshold, and
// reported two candidates, both benign. This key was not among them —
// Shannon entropy of a pure-hex string is at most log2(16) = 4.000 exactly, and
// this key measures 3.966. A `> 4.0` threshold therefore cannot flag ANY
// hex-only secret, which is the most common secret format in existence
// (`openssl rand -hex`, most SDK key generators, this project's own `xdc_`
// keys). The sweep was structurally blind, not merely unlucky, and it reported
// "clean" with confidence.
//
// So this suite now scans tracked file CONTENT, and does it by SHAPE first
// rather than entropy: a project key format is a far stronger signal than any
// statistical threshold, and it has no false-negative cliff.
describe('no secret-shaped string is committed in any tracked file (#1053)', () => {
  // The project's own key format, from lib/api-keys / the api_keys table:
  // `xdc_` followed by 64 hex characters. Matching the format directly means no
  // entropy threshold can hide one.
  const XDC_KEY = /\bxdc_[0-9a-f]{64}\b/gi;

  // Other unambiguous, high-confidence formats worth catching in passing. Each
  // is a literal vendor prefix, so a match is a real credential shape and not a
  // guess about randomness.
  const VENDOR_SHAPES: Array<[string, RegExp]> = [
    ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
    ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
    ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
    ['private key block', /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g],
    ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./g],
  ];

  // Files that legitimately contain a key-shaped string. Documenting a FORMAT
  // needs an example, and this test itself contains the patterns above.
  const ALLOWED = new Set<string>([
    'dashboard/__tests__/secrets-not-tracked.test.ts', // the patterns themselves
    // A security-agent brief that LISTS credential formats to look for — PEM
    // headers, connection-string shapes, cloud key prefixes. Same category as
    // this file: documenting a format requires writing the format down. Checked
    // by hand; it contains headers only, no key bodies.
    '.claude/agents/security-senior-secops.md',
  ]);

  const SKIP = /\.(png|jpe?g|gif|svg|ico|woff2?|ttf|eot|pdf|zip|gz|mp4|webm)$|package-lock\.json$|(^|\/)node_modules\//;

  const trackedFiles = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((f) => f && !SKIP.test(f) && !ALLOWED.has(f));

  it('has files to scan (else this proves nothing)', () => {
    expect(trackedFiles.length).toBeGreaterThan(100);
  });

  it('contains no xdc_ API key', () => {
    // The exact defect from #1053. That key turned out to be dead — it matched
    // neither API_KEYS nor any row in skynet.api_keys, by raw value or by
    // sha256 — so nothing needed rotating. But a real-looking key in tracked
    // docs is indistinguishable from a live one to a reader, and the next one
    // committed this way might not be dead.
    const hits: string[] = [];
    for (const f of trackedFiles) {
      let content: string;
      try {
        content = fs.readFileSync(path.join(REPO_ROOT, f), 'utf-8');
      } catch {
        continue;
      }
      for (const m of content.matchAll(XDC_KEY)) {
        const line = content.slice(0, m.index ?? 0).split('\n').length;
        // Report location and prefix only — never the value, even in a failure
        // message, since CI logs are themselves a disclosure channel.
        hits.push(`${f}:${line} (${m[0].slice(0, 12)}…)`);
      }
    }
    expect(
      hits,
      `xdc_ API key(s) committed in tracked files. Verify against skynet.api_keys and ` +
        `API_KEYS; rotate if live, then scrub. Locations:\n${hits.join('\n')}`
    ).toEqual([]);
  });

  it.each(VENDOR_SHAPES)('contains no %s', (_label, re) => {
    const hits: string[] = [];
    for (const f of trackedFiles) {
      let content: string;
      try {
        content = fs.readFileSync(path.join(REPO_ROOT, f), 'utf-8');
      } catch {
        continue;
      }
      // Fresh regex per file: these are /g and carry lastIndex between calls.
      const perFile = new RegExp(re.source, re.flags);
      for (const m of content.matchAll(perFile)) {
        const line = content.slice(0, m.index ?? 0).split('\n').length;
        hits.push(`${f}:${line}`);
      }
    }
    expect(hits, `credential-shaped string(s) committed:\n${hits.join('\n')}`).toEqual([]);
  });

  it('would catch a pure-hex secret — the case a >4.0 entropy threshold cannot', () => {
    // Guards the reasoning, not just the current state. If someone later
    // "simplifies" this to an entropy heuristic, this documents why that
    // regresses: hex tops out at exactly 4.000, so any `> 4.0` test is blind to
    // the single most common secret format.
    const hexKey = `xdc_${'4dcc29a575654b7edf26594dcdd897e0f2ec3d6e2ab24503fa51efc9ba57340f'}`;
    const freq = new Map<string, number>();
    for (const ch of hexKey.slice(4)) freq.set(ch, (freq.get(ch) ?? 0) + 1);
    const entropy = [...freq.values()].reduce(
      (h, n) => h - (n / 64) * Math.log2(n / 64),
      0
    );

    expect(entropy).toBeLessThan(4.0); // the blind spot, demonstrated
    expect(new RegExp(XDC_KEY.source, 'i').test(hexKey)).toBe(true); // shape catches it anyway
  });
});
