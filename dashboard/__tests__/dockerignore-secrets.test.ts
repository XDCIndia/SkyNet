import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import ignore from 'ignore';

// Regression guard for #961 (secrets-in-context half of #960): the docker
// build context for dashboard/Dockerfile is `./dashboard` (see
// docker-compose.yml `dashboard`/`websocket`/`ethstats` services), and the
// builder/sidecars stages do `COPY . .` / `COPY package.json ...`. Before
// this fix there was NO dashboard/.dockerignore (only a root .dockerignore,
// which does not apply to that context), so a real build would bake
// dashboard/.env — DATABASE_URL with the live password, API_KEYS,
// ADMIN_SECRET, ADMIN_API_KEY, DASHBOARD_API_KEY, JWT_SECRET — plus
// .env.local and any .env.bak.* files into an image layer.
//
// This test does not require Docker: it loads dashboard/.dockerignore with
// the same gitignore-style matcher semantics Docker's ignore-file parser
// implements, and asserts real secret-bearing filenames are excluded from
// the build context while .env.example (safe, no real values) still ships.
//
// Confirmed failing without the fix: with dashboard/.dockerignore deleted,
// `ig.ignores('.env')` etc. all return false (nothing is excluded), so every
// assertion below throws — see PR description for the exact command.

describe('dashboard/.dockerignore — excludes secrets from the build context (#961)', () => {
  const dockerignorePath = path.resolve(__dirname, '../.dockerignore');
  const contents = fs.readFileSync(dockerignorePath, 'utf-8');
  const ig = ignore().add(contents);

  const mustBeIgnored = [
    '.env',
    '.env.local',
    '.env.production.local',
    '.env.bak.20260714',
    '.env.bak.1',
    // The shape the original pattern set actually missed: `.env.bak.*` does NOT
    // match `.env.local.bak.<ts>`, and a real file of that name was sitting in
    // the build context carrying live credentials.
    '.env.local.bak.1785002048',
    '.env.local.bak.99',
    'secret.env',
    'id_rsa.key',
    'server.pem',
    'node_modules/some-pkg/index.js',
    '.next/server/app/page.js',
    '.git/config',
  ];

  it.each(mustBeIgnored)('ignores %s', (file) => {
    expect(ig.ignores(file)).toBe(true);
  });

  const mustNotBeIgnored = ['.env.example', 'package.json', 'next.config.mjs', 'app/page.tsx'];

  it.each(mustNotBeIgnored)('does not ignore %s', (file) => {
    expect(ig.ignores(file)).toBe(false);
  });

  it('dashboard/.dockerignore exists (regression: was absent before #961)', () => {
    expect(fs.existsSync(dockerignorePath)).toBe(true);
  });

  // A hardcoded list only covers the filenames someone thought of, and the one
  // that actually leaked (`.env.local.bak.<ts>`) was not among them. This walks
  // the real directory instead, so any future `.env*` variant an operator drops
  // here — a new backup suffix, a per-environment file — fails the build rather
  // than silently entering an image layer. Only the committed `.example`
  // templates are allowed through.
  it('excludes every real .env* file present in the context except the committed templates', () => {
    const contextDir = path.resolve(__dirname, '..');
    const envFiles = fs.readdirSync(contextDir).filter((f) => f.startsWith('.env'));

    // If this ever hits zero the test has stopped proving anything — most likely
    // because it is running somewhere without the real files (a bare worktree).
    expect(envFiles.length).toBeGreaterThan(0);

    const leaked = envFiles.filter((f) => !f.endsWith('.example') && !ig.ignores(f));
    expect(
      leaked,
      `these secret-bearing files would enter the Docker build context: ${leaked.join(', ')}`
    ).toEqual([]);

    // And the templates must still ship, or the image loses its reference config.
    for (const tmpl of envFiles.filter((f) => f.endsWith('.example'))) {
      expect(ig.ignores(tmpl), `${tmpl} is a committed template and must not be excluded`).toBe(false);
    }
  });
});

// The dashboard/.dockerignore above only governs the `./dashboard` context used
// by docker-compose. `deploy/all-in-one/Dockerfile` builds from the REPOSITORY
// ROOT and does `COPY dashboard/ .`, so it is governed by the root .dockerignore
// instead — which carried no secret patterns at all until #961, meaning that
// image baked every dashboard/.env* file including live credentials. Fixing only
// the dashboard-context file would have closed #961 over the reachable path.
describe('root .dockerignore — governs deploy/all-in-one (repo-root context)', () => {
  const rootIgnorePath = path.resolve(__dirname, '../../.dockerignore');
  const rootIg = ignore().add(fs.readFileSync(rootIgnorePath, 'utf-8'));

  it('excludes every real dashboard/.env* secret from the repo-root context', () => {
    const dashDir = path.resolve(__dirname, '..');
    const envFiles = fs.readdirSync(dashDir).filter((f) => f.startsWith('.env'));
    expect(envFiles.length).toBeGreaterThan(0);

    const leaked = envFiles
      .filter((f) => !f.endsWith('.example'))
      .filter((f) => !rootIg.ignores(`dashboard/${f}`));
    expect(
      leaked,
      `these would be baked into the all-in-one image: ${leaked.join(', ')}`
    ).toEqual([]);
  });

  it('still ships the committed templates', () => {
    expect(rootIg.ignores('dashboard/.env.example')).toBe(false);
    expect(rootIg.ignores('dashboard/.env.local.example')).toBe(false);
  });
});
