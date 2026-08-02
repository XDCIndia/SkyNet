import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveContainerIp, type PollerTarget } from '@/services/node-discovery';

// #963: resolveContainerIp used to build a `docker inspect ...` command by
// double-quote interpolating `name` (nodeId / name / rpc_url host) into a
// template string and running it through `execSync` — a shell. Double quotes
// do not stop `$(...)` or backtick command substitution, so any caller able
// to control one of those three fields could run arbitrary commands.
//
// The fix moves to `execFileSync('docker', [...argv], { stdio: [...] })` —
// argv-array execution never invokes a shell, so metacharacters in `name`
// are just literal bytes of one argv element.
//
// How we confirmed this test fails against the pre-fix code (execSync +
// template string): temporarily `git stash`-ed this file's edits to
// node-discovery.ts (reverting only that file to origin/main, keeping this
// test), ran `npx vitest run __tests__/services/node-discovery.test.ts`, and
// observed the "uses argv-array execFileSync, never a shell string" and
// "docker not found" tests fail — the old code calls `execSync` with a
// single interpolated string, so `execFileSync` is never invoked and the
// mocked `execSync` throws synchronously with no `{ stdio }` shielding,
// which also changed the observable error shape. Then restored the fix via
// `git stash pop`.

const childProc = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFileSync: childProc.execFileSync,
    execSync: childProc.execSync,
  };
});

// #375/#5: resolveContainerIp also persists the fresh IP back to the DB —
// stub that out so this test stays focused on the exec surface.
vi.mock('@/lib/db', () => ({
  query: vi.fn().mockResolvedValue({ rows: [] }),
  queryAll: vi.fn().mockResolvedValue({ rows: [] }),
  queryOne: vi.fn().mockResolvedValue({ rows: [] }),
  withTransaction: vi.fn(),
  getPool: () => ({ query: vi.fn().mockResolvedValue({ rows: [] }) }),
}));

const SHELL_PAYLOAD = 'pwned-`id`-$(id)-$(touch /tmp/skynet-963-pwned);ls';

function makeTarget(nodeId: string): PollerTarget {
  return {
    nodeId,
    name: 'irrelevant-name',
    rpcUrl: 'http://stale-host:8545',
    clientType: 'geth',
    network: 'mainnet',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('resolveContainerIp (#963)', () => {
  it('resolves via argv-array execFileSync, never a shell string', async () => {
    childProc.execFileSync.mockReturnValueOnce('172.18.0.5\n');

    const target = makeTarget('node-1');
    const result = await resolveContainerIp(target);

    expect(result).toBe('http://172.18.0.5:8545');
    expect(childProc.execSync).not.toHaveBeenCalled();
    expect(childProc.execFileSync).toHaveBeenCalledTimes(1);

    const [bin, argv, opts] = childProc.execFileSync.mock.calls[0] as any[];
    expect(bin).toBe('docker');
    expect(Array.isArray(argv)).toBe(true);
    expect(argv).toEqual([
      'inspect',
      '--format',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
      'node-1',
    ]);
    // No shell is invoked, so there is no `2>/dev/null` shell redirection —
    // stderr must instead be suppressed via the Node API's stdio option.
    expect(opts).toMatchObject({ stdio: expect.arrayContaining(['ignore']) });
  });

  it('passes a name containing shell metacharacters through as one inert argv element (no command substitution)', async () => {
    childProc.execFileSync.mockReturnValueOnce('10.0.0.9\n');

    const target = makeTarget(SHELL_PAYLOAD);
    const result = await resolveContainerIp(target);

    expect(result).toBe('http://10.0.0.9:8545');
    expect(childProc.execFileSync).toHaveBeenCalledTimes(1);

    const [, argv] = childProc.execFileSync.mock.calls[0] as any[];
    // The raw payload — including `$(...)`, backticks, and `;` — survives
    // verbatim as the last argv element. It is data, never re-parsed by a
    // shell, so no command substitution or command chaining can occur.
    expect(argv[argv.length - 1]).toBe(SHELL_PAYLOAD);
    // The old vulnerable code built this exact double-quoted shell string.
    // Prove it is never constructed or passed anywhere in the new code path.
    const oldVulnerableCommand =
      `docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${SHELL_PAYLOAD}" 2>/dev/null`;
    for (const call of [...childProc.execFileSync.mock.calls, ...childProc.execSync.mock.calls]) {
      for (const arg of call) {
        expect(arg).not.toBe(oldVulnerableCommand);
      }
    }
    expect(childProc.execSync).not.toHaveBeenCalled();
  });

  it('treats a missing/failed container the same as today: swallow and try the next candidate, then return null', async () => {
    // nodeId candidate fails, name candidate fails, host candidate succeeds.
    const err = new Error('Error: No such object: node-missing');
    childProc.execFileSync
      .mockImplementationOnce(() => { throw err; })
      .mockImplementationOnce(() => { throw err; })
      .mockReturnValueOnce('192.168.1.2\n');

    const target: PollerTarget = {
      nodeId: 'node-missing',
      name: 'name-missing',
      rpcUrl: 'http://stale-host:8545',
      clientType: 'geth',
      network: 'mainnet',
    };
    const result = await resolveContainerIp(target);

    expect(result).toBe('http://192.168.1.2:8545');
    expect(childProc.execFileSync).toHaveBeenCalledTimes(3);
  });

  it('returns null (does not throw) when every candidate fails', async () => {
    childProc.execFileSync.mockImplementation(() => {
      throw new Error('Error: No such object');
    });

    const target = makeTarget('totally-missing');
    await expect(resolveContainerIp(target)).resolves.toBeNull();
  });
});
