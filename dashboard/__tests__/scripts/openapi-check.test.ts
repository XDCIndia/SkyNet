import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #504: openapi-check.mjs is the coverage gate that fails CI when a route
// handler (or one of its HTTP methods) is missing from openapi.yaml.

const CHECK_SCRIPT = join(__dirname, '..', '..', 'scripts', 'openapi-check.mjs');

interface RunResult {
  status: number;
  output: string;
}

function runCheck(appDir: string, spec: string): RunResult {
  try {
    const output = execFileSync('node', [CHECK_SCRIPT, '--app-dir', appDir, '--spec', spec], {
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
let appDir: string;
let specPath: string;

function addRoute(rel: string, methods: string[] = ['GET']) {
  const dir = join(appDir, rel);
  mkdirSync(dir, { recursive: true });
  const exports = methods.map((m) => `export async function ${m}() {}`).join('\n');
  writeFileSync(join(dir, 'route.ts'), exports + '\n');
}

function writeSpec(paths: Record<string, string[]>) {
  const blocks = Object.entries(paths)
    .map(([p, methods]) => {
      const ops = methods
        .map((m) => `    ${m}:\n      summary: test\n      responses:\n        '200':\n          description: OK`)
        .join('\n');
      return `  ${p}:\n${ops}`;
    })
    .join('\n');
  writeFileSync(specPath, `openapi: 3.0.3\ninfo:\n  title: t\n  version: 0.0.1\npaths:\n${blocks}\n`);
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'openapi-check-'));
  appDir = join(work, 'app', 'api');
  specPath = join(work, 'openapi.yaml');
  mkdirSync(appDir, { recursive: true });
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('openapi-check.mjs (#504)', () => {
  it('passes when every route and method is documented', () => {
    addRoute('v1/health', ['GET']);
    writeSpec({ '/api/v1/health': ['get'] });
    const res = runCheck(appDir, specPath);
    expect(res.status).toBe(0);
    expect(res.output).toContain('OK');
  });

  it('fails when a route handler is missing from the spec', () => {
    addRoute('v1/ghost', ['GET']);
    writeSpec({ '/api/v1/health': ['get'] });
    const res = runCheck(appDir, specPath);
    expect(res.status).toBe(1);
    expect(res.output).toContain('MISSING PATH');
    expect(res.output).toContain('/api/v1/ghost');
  });

  it('fails when an exported method is missing from the spec', () => {
    addRoute('v1/multi', ['GET', 'POST']);
    writeSpec({
      '/api/v1/health': ['get'],
      '/api/v1/ghost': ['get'],
      '/api/v1/multi': ['get'],
    });
    const res = runCheck(appDir, specPath);
    expect(res.status).toBe(1);
    expect(res.output).toContain('MISSING METHOD');
    expect(res.output).toContain('POST /api/v1/multi');
  });

  it('maps Next.js dynamic segments to OpenAPI path params', () => {
    addRoute('v1/nodes/[id]', ['DELETE']);
    writeSpec({
      '/api/v1/health': ['get'],
      '/api/v1/ghost': ['get'],
      '/api/v1/multi': ['get', 'post'],
      '/api/v1/nodes/{id}': ['delete'],
    });
    const res = runCheck(appDir, specPath);
    expect(res.status).toBe(0);
  });

  it('passes against the real app directory and committed spec', () => {
    const realAppDir = join(__dirname, '..', '..', 'app', 'api');
    const realSpec = join(__dirname, '..', '..', 'openapi.yaml');
    const res = runCheck(realAppDir, realSpec);
    expect(res.status).toBe(0);
    expect(res.output).toContain('OK');
  });
});
