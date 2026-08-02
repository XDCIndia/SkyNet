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
});
