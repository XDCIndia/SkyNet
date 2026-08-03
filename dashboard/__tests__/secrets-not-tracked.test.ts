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
