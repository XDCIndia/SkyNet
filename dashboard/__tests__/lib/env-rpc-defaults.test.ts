/**
 * #827 — both hardcoded RPC defaults in lib/env.ts previously pointed at
 * hosts confirmed (2026-07-28, POST eth_chainId) to return HTTP 502 on every
 * real RPC call:
 *   XDC_RPC_URL         default was 'https://new.xdcrpc.com'
 *   XDC_APOTHEM_RPC_URL default was 'https://apothem.xdcrpc.com'
 *
 * Because these are zod `.default()` values they win whenever the var is
 * absent — a fresh clone, CI run, or container without an explicit override
 * silently talked to a dead upstream. Decision made in #827: keep defaults
 * (rather than making the vars required, which would crash every such
 * environment at startup) but point them at hosts confirmed to answer real
 * RPC calls — matching the same hosts production's .env override already
 * uses.
 *
 * Same reasoning applies to the DATABASE_URL dev-mode fallback, which
 * caused a real production outage on 2026-07-28 (#828): Postgres here
 * listens on 5433, not the dev fallback's hardcoded 5432.
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { env } from '@/lib/env';

const dashboardRoot = path.resolve(__dirname, '..', '..');
const envPath = path.join(dashboardRoot, 'lib', 'env.ts');
const tsxBin = path.join(dashboardRoot, 'node_modules', '.bin', 'tsx');

/** Spawn an isolated child so lib/env's module-level parseEnv() side effect
 * runs fresh against a fully-controlled process.env (mirrors the pattern in
 * __tests__/lib/env-deprecation.test.ts). */
function runEnvModule(
  extraEnv: Record<string, string | undefined>
): { stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-rpc-defaults-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'entry.ts'),
      `import { env } from '${envPath}'\nconsole.log(JSON.stringify(env));\n`
    );
    const childEnv = { ...process.env } as Record<string, string | undefined>;
    // Strip everything this suite controls explicitly, so leftovers from the
    // host shell (or a real .env, absent in this worktree) can't leak in.
    for (const key of [
      'DATABASE_URL',
      'API_KEYS',
      'XDC_RPC_URL',
      'XDC_APOTHEM_RPC_URL',
      'RPC_URL',
      'NODE_ENV',
    ]) {
      delete childEnv[key];
    }
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        delete childEnv[key];
      } else {
        childEnv[key] = value;
      }
    }
    const result = spawnSync(tsxBin, [path.join(dir, 'entry.ts')], {
      cwd: dir,
      env: childEnv as NodeJS.ProcessEnv,
      encoding: 'utf-8',
    });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('lib/env.ts — #827 RPC defaults (schema level)', () => {
  it('defaults XDC_RPC_URL to a working public endpoint, never the dead new.xdcrpc.com host', () => {
    expect(env.XDC_RPC_URL).toBe('https://rpc.xdc.network');
    expect(env.XDC_RPC_URL).not.toContain('new.xdcrpc.com');
  });

  it('defaults XDC_APOTHEM_RPC_URL to a working public endpoint, never the dead apothem.xdcrpc.com host', () => {
    expect(env.XDC_APOTHEM_RPC_URL).toBe('https://rpc.apothem.network');
    expect(env.XDC_APOTHEM_RPC_URL).not.toContain('apothem.xdcrpc.com');
  });

  it('an explicit override still wins over the default', () => {
    const { stdout } = runEnvModule({
      DATABASE_URL: 'postgresql://u:p@localhost:5433/skynet',
      API_KEYS: 'test_key',
      NODE_ENV: 'test',
      XDC_RPC_URL: 'https://custom-rpc.example.com',
    });
    const parsed = JSON.parse(stdout.trim().split('\n').pop()!);
    expect(parsed.XDC_RPC_URL).toBe('https://custom-rpc.example.com');
  });
});

describe('lib/env.ts — #827/#828 dev-mode fallback object', () => {
  it('falls back to working RPC defaults and the real local Postgres port (5433), not 5432, when required vars are missing', () => {
    const { stdout, stderr } = runEnvModule({
      NODE_ENV: undefined,
      DATABASE_URL: undefined,
      API_KEYS: undefined,
    });

    expect(stderr).toContain('Running with partial configuration');

    const parsed = JSON.parse(stdout.trim().split('\n').pop()!);
    expect(parsed.DATABASE_URL).toBe('postgresql://localhost:5433/skynet');
    expect(parsed.XDC_RPC_URL).toBe('https://rpc.xdc.network');
    expect(parsed.XDC_APOTHEM_RPC_URL).toBe('https://rpc.apothem.network');
  });

  it('still refuses to boot in production with missing required vars (#461) — the dev fallback never applies there', () => {
    const { status, stderr } = spawnSyncEnvModuleExpectingThrow({
      NODE_ENV: 'production',
      DATABASE_URL: undefined,
      API_KEYS: undefined,
    });
    expect(status).not.toBe(0);
    expect(stderr).toContain('Environment validation failed');
  });
});

function spawnSyncEnvModuleExpectingThrow(
  extraEnv: Record<string, string | undefined>
): { status: number | null; stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-rpc-defaults-throw-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'entry.ts'),
      `import '${envPath}'\nconsole.log('should not reach here');\n`
    );
    const childEnv = { ...process.env } as Record<string, string | undefined>;
    for (const key of ['DATABASE_URL', 'API_KEYS', 'XDC_RPC_URL', 'XDC_APOTHEM_RPC_URL', 'RPC_URL', 'NODE_ENV']) {
      delete childEnv[key];
    }
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
    const result = spawnSync(tsxBin, [path.join(dir, 'entry.ts')], {
      cwd: dir,
      env: childEnv as NodeJS.ProcessEnv,
      encoding: 'utf-8',
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
