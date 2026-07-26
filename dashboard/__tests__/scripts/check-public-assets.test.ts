import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #461 / #447: check-public-assets.mjs is the CI gate that syntax-checks every
// JS asset under public/ (`node --check`), so a broken sw.js can no longer
// ship unnoticed — public/ is served verbatim and never compiled or linted.

const CHECK_SCRIPT = join(__dirname, '..', '..', 'scripts', 'check-public-assets.mjs');

interface RunResult {
  status: number;
  output: string;
}

function runCheck(publicDir?: string): RunResult {
  const args = publicDir ? [CHECK_SCRIPT, publicDir] : [CHECK_SCRIPT];
  try {
    const output = execFileSync('node', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

let work: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'public-assets-'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('check-public-assets.mjs (#461)', () => {
  it('passes against the committed public/ directory', () => {
    const res = runCheck();
    expect(res.status).toBe(0);
    expect(res.output).toContain('sw.js');
  });

  it('fails when a public JS asset has a syntax error', () => {
    writeFileSync(join(work, 'broken.js'), 'self.addEventListener("fetch", (e) => {\n');
    const res = runCheck(work);
    expect(res.status).toBe(1);
    expect(res.output).toContain('broken.js');
  });

  it('fails closed when the directory contains no JS assets', () => {
    rmSync(join(work, 'broken.js'), { force: true });
    const res = runCheck(work);
    expect(res.status).toBe(1);
    expect(res.output).toContain('no JS files');
  });
});
