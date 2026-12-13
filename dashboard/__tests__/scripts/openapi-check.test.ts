import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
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

// spawnSync (not execFileSync) so stdout+stderr are combined on *both* the
// success and failure paths — the #982 accuracy check below only ever warns
// (exit 0) via console.warn (stderr), which execFileSync's return value
// would silently drop on success.
function runCheck(appDir: string, spec: string): RunResult {
  const res = spawnSync('node', [CHECK_SCRIPT, '--app-dir', appDir, '--spec', spec], {
    encoding: 'utf8',
  });
  return { status: res.status ?? 1, output: `${res.stdout ?? ''}${res.stderr ?? ''}` };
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
    expect(res.status, res.output).toBe(0);
    expect(res.output).toContain('OK');
  });
});

// #982: openapi.yaml drifted from the code it documents (watchdog POST
// documented 201, the handler always returned NextResponse.json's default of
// 200; the audit log documented a `page` parameter the handler never reads,
// while silently accepting the `offset` it actually uses). The presence gate
// above can't catch that class of bug — every route still had *a* spec
// entry. These tests cover the accuracy check added alongside the fixes:
// it compares status codes and query parameter names against the route
// source, and reports drift as a WARNING (not a coverage failure), since the
// detection is a best-effort regex match, not a real TS/YAML parse.
describe('openapi-check.mjs — status/parameter accuracy (#982)', () => {
  // Each case gets its own app-dir/spec pair (isolated from the #504 suite's
  // shared `appDir`/`specPath`, which already has v1/health, v1/ghost, etc.
  // routes on disk by this point) so the spec only needs to document the one
  // route under test.
  function isolated() {
    const dir = mkdtempSync(join(tmpdir(), 'openapi-drift-'));
    const isolatedAppDir = join(dir, 'app', 'api');
    const isolatedSpecPath = join(dir, 'openapi.yaml');
    mkdirSync(isolatedAppDir, { recursive: true });
    return { dir, appDir: isolatedAppDir, specPath: isolatedSpecPath };
  }

  function writeRoute(dir: string, rel: string, source: string) {
    const routeDir = join(dir, rel);
    mkdirSync(routeDir, { recursive: true });
    writeFileSync(join(routeDir, 'route.ts'), source);
  }

  it('warns, but does not fail, when a handler returns a status code the spec never documents', () => {
    const { dir, appDir: isoAppDir, specPath: isoSpecPath } = isolated();
    try {
      writeRoute(
        isoAppDir,
        'v1/ping',
        `import { NextResponse } from 'next/server';
export async function POST() {
  return NextResponse.json({ ok: true });
}
`
      );
      writeFileSync(
        isoSpecPath,
        `openapi: 3.0.3\ninfo:\n  title: t\n  version: 0.0.1\npaths:\n` +
          `  /api/v1/ping:\n    post:\n      summary: test\n      responses:\n        '201':\n          description: Created\n`
      );
      const res = runCheck(isoAppDir, isoSpecPath);
      expect(res.status).toBe(0); // accuracy drift is a warning, not a coverage error
      expect(res.output).toContain('STATUS DRIFT');
      expect(res.output).toContain('POST /api/v1/ping');
      expect(res.output).toContain('code returns 200, not documented');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns when a handler reads a query parameter the spec never documents', () => {
    const { dir, appDir: isoAppDir, specPath: isoSpecPath } = isolated();
    try {
      writeRoute(
        isoAppDir,
        'v1/list',
        `import { NextRequest, NextResponse } from 'next/server';
export async function GET(req: NextRequest) {
  const offset = req.nextUrl.searchParams.get('offset');
  return NextResponse.json({ offset });
}
`
      );
      writeFileSync(
        isoSpecPath,
        `openapi: 3.0.3\ninfo:\n  title: t\n  version: 0.0.1\npaths:\n` +
          `  /api/v1/list:\n    get:\n      summary: test\n      parameters:\n        - name: page\n          in: query\n          schema:\n            type: integer\n      responses:\n        '200':\n          description: OK\n`
      );
      const res = runCheck(isoAppDir, isoSpecPath);
      expect(res.status).toBe(0);
      expect(res.output).toContain('PARAM DRIFT');
      expect(res.output).toContain("code reads query param 'offset', not documented");
      expect(res.output).toContain("spec documents query param 'page', code never reads it");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not warn when documented status codes and query params match the handler', () => {
    const { dir, appDir: isoAppDir, specPath: isoSpecPath } = isolated();
    try {
      writeRoute(
        isoAppDir,
        'v1/clean',
        `import { NextRequest, NextResponse } from 'next/server';
export async function GET(req: NextRequest) {
  const offset = req.nextUrl.searchParams.get('offset');
  return NextResponse.json({ offset });
}
`
      );
      writeFileSync(
        isoSpecPath,
        `openapi: 3.0.3\ninfo:\n  title: t\n  version: 0.0.1\npaths:\n` +
          `  /api/v1/clean:\n    get:\n      summary: test\n      parameters:\n        - name: offset\n          in: query\n          schema:\n            type: integer\n      responses:\n        '200':\n          description: OK\n`
      );
      const res = runCheck(isoAppDir, isoSpecPath);
      expect(res.status).toBe(0);
      expect(res.output).not.toContain('DRIFT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
