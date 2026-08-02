/**
 * #963: scripts/skynet-monitor.js used to restart the PM2 app via
 * `exec(\`pm2 restart ${CONFIG.pm2AppName}\`)` — a shell string built from
 * an env-configured value. The fix moves to
 * `execFileImpl('pm2', ['restart', CONFIG.pm2AppName], cb)`, an argv-array
 * call that never invokes a shell, so shell metacharacters in pm2AppName
 * are inert regardless of where that value ultimately comes from.
 *
 * SAFETY: these tests load the script as a plain `require()` (require.main
 * !== module, so it never touches process signal handlers and never starts
 * its setInterval loop) and immediately replace the module's execFile
 * implementation via the `_setExecFileForTest` seam with a fake that never
 * spawns a subprocess. This is a deliberate dependency-injection seam
 * (rather than `vi.mock('child_process', ...)`) precisely because this
 * script lives outside the dashboard package root — an earlier attempt at
 * this test used `vi.mock('child_process')` with a dynamic `import()` of
 * the external file path, which silently failed to intercept and caused a
 * REAL `pm2 restart` to run against this host twice (both calls errored
 * with "Process or Namespace ... not found" since no pm2 app by either
 * name exists here — no app was actually restarted, and the shell-metachar
 * payload's `$(touch ...)` did NOT fire, confirming the argv-array fix
 * behaves correctly for real, but the real command still should never have
 * run). The `_setExecFileForTest` seam makes that class of mistake
 * structurally impossible: there is no code path back to the real
 * `child_process.execFile` once the fake is installed.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SCRIPT = path.resolve(__dirname, '../../../scripts/skynet-monitor.js');
const SHELL_PAYLOAD = 'xdcnetown-`id`-$(id)-$(touch /tmp/skynet-963-pwned);ls';
// Redirect away from the real /var/log/skynet-monitor.log default so test
// runs never write into the production monitor's actual log file.
const TEST_LOG_FILE = path.join(os.tmpdir(), `skynet-963-test-${process.pid}.log`);

function loadFreshMonitor(pm2AppName: string) {
  process.env.SKYNET_PM2_APP = pm2AppName;
  process.env.SKYNET_MONITOR_LOG = TEST_LOG_FILE;
  delete require.cache[require.resolve(SCRIPT)];
  const mod = require(SCRIPT);
  return mod as {
    restartApp: () => Promise<boolean>;
    CONFIG: { pm2AppName: string };
    _setExecFileForTest: (fn: (...args: any[]) => void) => void;
  };
}

beforeEach(() => {
  delete process.env.SKYNET_PM2_APP;
  delete process.env.SKYNET_MONITOR_LOG;
});

describe('skynet-monitor restartApp (#963)', () => {
  it('restarts pm2 via argv-array execFile, never a shell string', async () => {
    const calls: any[] = [];
    const mod = loadFreshMonitor('xdcnetown');
    mod._setExecFileForTest((bin: string, args: string[], cb: any) => {
      calls.push([bin, args]);
      cb(null, 'restarted\n', '');
    });

    expect(mod.CONFIG.pm2AppName).toBe('xdcnetown');
    const result = await mod.restartApp();

    expect(result).toBe(true);
    expect(calls).toHaveLength(1);
    const [bin, args] = calls[0];
    expect(bin).toBe('pm2');
    expect(Array.isArray(args)).toBe(true);
    expect(args).toEqual(['restart', 'xdcnetown']);
  });

  it('passes an app name containing shell metacharacters through as one inert argv element (no command substitution)', async () => {
    const calls: any[] = [];
    const mod = loadFreshMonitor(SHELL_PAYLOAD);
    mod._setExecFileForTest((bin: string, args: string[], cb: any) => {
      calls.push([bin, args]);
      cb(null, 'restarted\n', '');
    });

    expect(mod.CONFIG.pm2AppName).toBe(SHELL_PAYLOAD);
    await mod.restartApp();

    expect(calls).toHaveLength(1);
    const [, args] = calls[0];
    // Raw payload survives verbatim as its own argv element — never
    // re-parsed by a shell, so `$(...)`/backticks/`;` cannot execute.
    expect(args[args.length - 1]).toBe(SHELL_PAYLOAD);
    expect(args).toEqual(['restart', SHELL_PAYLOAD]);
  });

  it('rejects when pm2 restart fails, same as today', async () => {
    const mod = loadFreshMonitor('xdcnetown');
    mod._setExecFileForTest((_bin: string, _args: string[], cb: any) => {
      cb(new Error('pm2 not found'), '', 'command not found');
    });

    await expect(mod.restartApp()).rejects.toThrow('pm2 not found');
  });

  it('source guard: restartApp never falls back to a bare exec()/execSync() call', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/\bexec(Sync)?\s*\(\s*[`'"]/);
  });
});
