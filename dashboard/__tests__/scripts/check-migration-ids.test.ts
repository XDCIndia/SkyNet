import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMigrations } from '../../scripts/check-migration-ids.mjs';

// #885 — PR-time migration-id gate. `lib/db/migrate.ts` already hard-fails on
// a duplicate migration id (#453), but only at apply/startup time — three
// production incidents (#778, #774, #228) trace back to exactly this bug
// class landing on `main` before anyone noticed. This suite pins
// scripts/check-migration-ids.mjs, the review-time equivalent, so a colliding
// id fails the normal test suite instead of a deploy.
//
// Real migrations/ fixtures live in a scratch directory rather than mutating
// the checked-in tree, so this suite can prove failure paths (duplicate id,
// missing down, orphan down, loose file) without ever touching a real
// migration — nothing here may add or renumber anything under migrations/.

const CHECK_SCRIPT = join(__dirname, '..', '..', 'scripts', 'check-migration-ids.mjs');
const REAL_MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

interface RunResult {
  status: number;
  output: string;
}

function runCheck(dir: string): RunResult {
  try {
    const output = execFileSync('node', [CHECK_SCRIPT, '--dir', dir], {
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

function migrationsDir(name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(dir: string, file: string, contents = '-- noop\n') {
  writeFileSync(join(dir, file), contents);
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'check-migration-ids-'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('#885 check-migration-ids — the real migrations/ tree', () => {
  it('passes today (main is clean of duplicate/missing/orphan/loose ids)', () => {
    const { errors } = checkMigrations(REAL_MIGRATIONS_DIR);
    expect(errors).toEqual([]);
  });

  it('the CLI exits 0 against the real tree', () => {
    const { status } = runCheck(REAL_MIGRATIONS_DIR);
    expect(status).toBe(0);
  });
});

describe('#885 check-migration-ids — duplicate id (the live #857-#864 failure mode)', () => {
  it('fails when two .up.sql files share a numeric id, naming both files and a remedy', () => {
    const dir = migrationsDir('duplicate');
    write(dir, '034_stats_charts_freshness.up.sql');
    write(dir, '034_stats_charts_freshness.down.sql');
    // This is exactly PR #858 vs main: a new migration reusing id 034 for
    // unrelated content.
    write(dir, '034_epoch_duty.up.sql');

    const { errors } = checkMigrations(dir);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('034');
    expect(errors[0]).toContain('034_stats_charts_freshness.up.sql');
    expect(errors[0]).toContain('034_epoch_duty.up.sql');
    // Must name the remedy, not just "duplicate found".
    expect(errors[0]?.toLowerCase()).toContain('renumber');
    expect(errors[0]).toMatch(/next free id is 0?\d+/i);

    const { status, output } = runCheck(dir);
    expect(status).toBe(1);
    expect(output).toContain('DUPLICATE ID 034');
    expect(output).toContain('034_epoch_duty.up.sql');
  });

  it('does not flag a normal up/down pair as a duplicate', () => {
    const dir = migrationsDir('normal-pair');
    write(dir, '900_something.up.sql');
    write(dir, '900_something.down.sql');
    expect(checkMigrations(dir).errors).toEqual([]);
  });
});

describe('#885 check-migration-ids — missing/orphan down files', () => {
  it('fails when an .up.sql has no matching .down.sql', () => {
    const dir = migrationsDir('missing-down');
    write(dir, '900_no_rollback.up.sql');

    const { errors } = checkMigrations(dir);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('MISSING DOWN');
    expect(errors[0]).toContain('900_no_rollback.up.sql');
    expect(errors[0]).toContain('900_no_rollback.down.sql');
  });

  it('does not flag ids on the frozen legacy allowlist (pre-dates the down-file convention)', () => {
    const dir = migrationsDir('legacy-allowlist');
    write(dir, '002_alert_tables.up.sql');
    expect(checkMigrations(dir).errors).toEqual([]);
  });

  it('fails on an orphan .down.sql with no matching .up.sql', () => {
    const dir = migrationsDir('orphan-down');
    write(dir, '900_ghost.down.sql');

    const { errors } = checkMigrations(dir);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('ORPHAN DOWN');
    expect(errors[0]).toContain('900_ghost.down.sql');
  });
});

describe('#885 check-migration-ids — loose files', () => {
  it('fails on a loose NNN_name.sql with no .up/.down suffix', () => {
    const dir = migrationsDir('loose');
    write(dir, '900_forgot_suffix.sql');

    const { errors } = checkMigrations(dir);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('LOOSE FILE');
    expect(errors[0]).toContain('900_forgot_suffix.sql');
  });

  it('ignores non-migration files instead of crashing (README.md, dotfiles)', () => {
    const dir = migrationsDir('non-migration-files');
    write(dir, '900_fine.up.sql');
    write(dir, '900_fine.down.sql');
    write(dir, 'README.md', '# migrations\n');
    write(dir, '.gitkeep', '');

    expect(() => checkMigrations(dir)).not.toThrow();
    expect(checkMigrations(dir).errors).toEqual([]);
  });
});

describe('#885 check-migration-ids — gaps are explicitly allowed', () => {
  it('does not fail when the numeric sequence has a gap (e.g. an unused id like 222)', () => {
    const dir = migrationsDir('gap');
    write(dir, '221_a.up.sql');
    write(dir, '221_a.down.sql');
    // 222 intentionally absent.
    write(dir, '223_b.up.sql');
    write(dir, '223_b.down.sql');

    const { errors } = checkMigrations(dir);
    expect(errors).toEqual([]);
  });
});

describe('#885 check-migration-ids — idempotency is a warning, not a gate', () => {
  it('warns (does not error) on CREATE UNIQUE INDEX without IF NOT EXISTS', () => {
    const dir = migrationsDir('non-idempotent');
    write(
      dir,
      '900_no_guard.up.sql',
      'CREATE UNIQUE INDEX some_key ON skynet.nodes (name);\n'
    );
    write(dir, '900_no_guard.down.sql');

    const { errors, warnings } = checkMigrations(dir);
    expect(errors).toEqual([]);
    expect(warnings.some((w) => w.includes('900_no_guard.up.sql'))).toBe(true);
  });

  it('the CLI still exits 0 when only warnings are present', () => {
    const dir = migrationsDir('non-idempotent-cli');
    write(
      dir,
      '900_no_guard.up.sql',
      'CREATE TABLE skynet.widgets (id int);\n'
    );
    write(dir, '900_no_guard.down.sql');

    const { status, output } = runCheck(dir);
    expect(status).toBe(0);
    // Warnings go to stderr (not captured on the success path by execFileSync's
    // return value), but the summary line on stdout still reports the count.
    expect(output).toContain('1 warning(s)');
  });

  it('does not warn when the IF [NOT] EXISTS guard is present', () => {
    const dir = migrationsDir('idempotent');
    write(
      dir,
      '900_guarded.up.sql',
      'CREATE TABLE IF NOT EXISTS skynet.widgets (id int);\n' +
        'CREATE UNIQUE INDEX IF NOT EXISTS widgets_key ON skynet.widgets (id);\n' +
        'ALTER TABLE skynet.widgets ADD COLUMN IF NOT EXISTS name text;\n' +
        'DROP TABLE IF EXISTS skynet.old_widgets;\n'
    );
    write(dir, '900_guarded.down.sql');

    expect(checkMigrations(dir).warnings).toEqual([]);
  });
});
