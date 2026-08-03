import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// #135: lib/env.ts must emit a one-time startup warning when the deprecated
// XDC_RPC_URL env var is used without the canonical RPC_URL. This test spawns
// an isolated tsx child process so the module-level parseEnv() side effect runs
// fresh for each env permutation.

const dashboardRoot = path.resolve(__dirname, '..', '..');
const envPath = path.join(dashboardRoot, 'lib', 'env.ts');
const tsxBin = path.join(dashboardRoot, 'node_modules', '.bin', 'tsx');

function runEnvModule(
  extraEnv: Record<string, string | undefined>
): { stdout: string; stderr: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-deprecation-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'entry.ts'),
      `import '${envPath}'\nconsole.log('env-loaded');\n`
    );
    const env = { ...process.env } as Record<string, string | undefined>;
    // Remove the RPC vars so each test controls them explicitly; undefined
    // values in extraEnv are applied by deletion below.
    delete env.RPC_URL;
    delete env.XDC_RPC_URL;
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
    // Ensure the base required vars are present.
    env.DATABASE_URL = extraEnv.DATABASE_URL ?? 'postgresql://localhost:5432/skynet';
    env.API_KEYS = extraEnv.API_KEYS ?? 'test_key';
    const result = spawnSync(tsxBin, [path.join(dir, 'entry.ts')], {
      cwd: dir,
      // #970: spawnSync's `env` overload wants NodeJS.ProcessEnv (which
      // next/types/global.d.ts augments with a required NODE_ENV literal
      // union) — `Record<string, string>` doesn't structurally satisfy that,
      // even though every value here is a plain string at runtime.
      env: env as unknown as NodeJS.ProcessEnv,
      encoding: 'utf-8',
    });
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('lib/env.ts — #135 XDC_RPC_URL deprecation warning', () => {
  it('warns when only XDC_RPC_URL is set', () => {
    const { stdout, stderr } = runEnvModule({
      RPC_URL: undefined,
      XDC_RPC_URL: 'https://new.xdcrpc.com',
    });
    const combined = stdout + stderr;
    expect(combined).toContain('XDC_RPC_URL is deprecated; rename to RPC_URL');
  });

  it('does not warn when RPC_URL is set', () => {
    const { stdout, stderr } = runEnvModule({
      RPC_URL: 'https://new.xdcrpc.com',
      XDC_RPC_URL: undefined,
    });
    const combined = stdout + stderr;
    expect(combined).not.toContain('XDC_RPC_URL is deprecated; rename to RPC_URL');
  });

  it('does not warn when both RPC_URL and XDC_RPC_URL are set', () => {
    const { stdout, stderr } = runEnvModule({
      RPC_URL: 'https://new.xdcrpc.com',
      XDC_RPC_URL: 'https://legacy.xdcrpc.com',
    });
    const combined = stdout + stderr;
    expect(combined).not.toContain('XDC_RPC_URL is deprecated; rename to RPC_URL');
  });

  it('does not warn when neither RPC variable is set', () => {
    const { stdout, stderr } = runEnvModule({
      RPC_URL: undefined,
      XDC_RPC_URL: undefined,
    });
    const combined = stdout + stderr;
    expect(combined).not.toContain('XDC_RPC_URL is deprecated; rename to RPC_URL');
  });
});
