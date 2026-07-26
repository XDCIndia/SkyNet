import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Regression guard for #349: `npm run ws` runs ws-server.ts outside Next.js,
// which is what normally loads .env.local, so the server died at startup with
// "DATABASE_URL environment variable is required". lib/load-env.ts restores
// the Next.js loading semantics (real env > .env.local > .env) for the
// standalone tsx servers; ws-server.ts must import it before anything else.
//
// This suite must NOT import lib/load-env itself — the side effect would load
// the real dashboard/.env.local into the vitest process. Instead it spawns a
// tsx child process whose cwd is a temp dir with fixture .env files.

const dashboardRoot = path.resolve(__dirname, '..', '..');
const loadEnvPath = path.join(dashboardRoot, 'lib', 'load-env.ts');
const wsServerPath = path.join(dashboardRoot, 'ws-server.ts');
const tsxBin = path.join(dashboardRoot, 'node_modules', '.bin', 'tsx');

function runWithEnvFiles(
  files: Record<string, string>,
  printExpr: string,
  extraEnv: Record<string, string> = {}
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-env-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    fs.writeFileSync(
      path.join(dir, 'entry.ts'),
      `import '${loadEnvPath}';\nconsole.log(${printExpr});\n`
    );
    return execFileSync(tsxBin, [path.join(dir, 'entry.ts')], {
      cwd: dir,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf-8',
    }).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('lib/load-env.ts — #349 .env.local loading for standalone servers', () => {
  it('loads .env.local then .env, never overriding the real environment', () => {
    const out = runWithEnvFiles(
      {
        '.env.local':
          'LOAD_ENV_TEST_LOCAL_ONLY=from-local\nLOAD_ENV_TEST_BOTH=from-local\nLOAD_ENV_TEST_SHELL=from-local\n',
        '.env': 'LOAD_ENV_TEST_BOTH=from-env\nLOAD_ENV_TEST_ENV_ONLY=from-env\n',
      },
      'JSON.stringify({' +
        'localOnly: process.env.LOAD_ENV_TEST_LOCAL_ONLY,' +
        'both: process.env.LOAD_ENV_TEST_BOTH,' +
        'envOnly: process.env.LOAD_ENV_TEST_ENV_ONLY,' +
        'shell: process.env.LOAD_ENV_TEST_SHELL,' +
        '})',
      { LOAD_ENV_TEST_SHELL: 'from-shell' }
    );
    expect(JSON.parse(out)).toEqual({
      localOnly: 'from-local',
      both: 'from-local', // .env.local beats .env
      envOnly: 'from-env',
      shell: 'from-shell', // real environment beats .env.local
    });
  });

  it('ignores missing .env files without throwing', () => {
    expect(runWithEnvFiles({}, "'ok'")).toBe('ok');
  });
});

describe('ws-server.ts — #349 env loading is wired in before config is read', () => {
  const source = fs.readFileSync(wsServerPath, 'utf-8');

  it('imports lib/load-env as the very first import', () => {
    const firstImport = source.match(/^import .*;$/m);
    expect(firstImport?.[0]).toBe("import './lib/load-env';");
  });

  it('loads env files before DATABASE_URL is read', () => {
    expect(source.indexOf("import './lib/load-env';")).toBeGreaterThanOrEqual(0);
    expect(source.indexOf("import './lib/load-env';")).toBeLessThan(
      source.indexOf('process.env.DATABASE_URL')
    );
  });
});

describe('lib/db/migrate.ts — #348 env loading is wired in before env is parsed', () => {
  const migratePath = path.join(dashboardRoot, 'lib', 'db', 'migrate.ts');
  const source = fs.readFileSync(migratePath, 'utf-8');

  it('imports ../load-env as the very first import', () => {
    const firstImport = source.match(/^import .*;$/m);
    expect(firstImport?.[0]).toBe("import '../load-env';");
  });

  it('loads env files before lib/env parses process.env', () => {
    expect(source.indexOf("import '../load-env';")).toBeGreaterThanOrEqual(0);
    expect(source.indexOf("import '../load-env';")).toBeLessThan(
      source.indexOf("from '../env'")
    );
  });
});
