import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// #455: scripts/backup-restore.sh had a `<> EOF` typo that produced an empty
// meta.json and a garbage `EOF` file, never verified archives, and restored
// over live node data with no confirmation or checksum check.

const SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'backup-restore.sh');

let work: string;
let backupDir: string;
let nodeDataDir: string;

function run(args: string[], extraEnv: Record<string, string> = {}, input = '') {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      BACKUP_DIR: backupDir,
      NODE_DATA_DIR: nodeDataDir,
      ...extraEnv,
    },
    cwd: work,
  });
}

function backupNames(): string[] {
  return readdirSync(backupDir)
    .filter((f) => f.endsWith('.meta.json'))
    .map((f) => f.replace(/\.meta\.json$/, ''));
}

function firstBackupName(): string {
  const name = backupNames()[0];
  if (!name) throw new Error('expected a backup to exist');
  return name;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'backup-restore-'));
  backupDir = join(work, 'backups');
  nodeDataDir = join(work, 'xdcdata');
  mkdirSync(backupDir, { recursive: true });
  mkdirSync(join(nodeDataDir, 'chaindata'), { recursive: true });
  writeFileSync(join(nodeDataDir, 'chaindata', 'block-1'), 'original-data');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('backup-restore.sh (#455)', () => {
  it('create writes valid metadata, no stray EOF file, and verifies the archive', () => {
    const res = run(['create']);
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(res.stdout).toContain('Backup verification successful');

    const names = backupNames();
    expect(names).toHaveLength(1);

    const meta = JSON.parse(readFileSync(join(backupDir, `${names[0]}.meta.json`), 'utf8'));
    expect(meta.backup_name).toBe(names[0]);
    expect(meta.node_data_dir).toBe(nodeDataDir);
    expect(meta.checksum).toMatch(/^[0-9a-f]{32}$/);

    const archive = readFileSync(join(backupDir, `${names[0]}.tar.gz`));
    const md5 = createHash('md5').update(archive).digest('hex');
    expect(meta.checksum).toBe(md5);

    // The old `<> EOF` bug left a garbage file literally named "EOF"
    expect(existsSync(join(work, 'EOF'))).toBe(false);
    expect(existsSync(join(backupDir, 'EOF'))).toBe(false);
  });

  it('verify succeeds for a freshly created backup', () => {
    expect(run(['create']).status).toBe(0);
    const name = firstBackupName();
    const res = run(['verify', name]);
    expect(res.status, res.stderr + res.stdout).toBe(0);
  });

  it('restore aborts without typed confirmation and leaves live data untouched', () => {
    expect(run(['create']).status).toBe(0);
    const name = firstBackupName();

    const res = run(['restore', name], {}, 'no\n');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('Restore aborted');
    expect(readFileSync(join(nodeDataDir, 'chaindata', 'block-1'), 'utf8')).toBe('original-data');
    // live data must not have been moved aside
    expect(existsSync(nodeDataDir)).toBe(true);
  });

  it('restore with FORCE=1 verifies the checksum and restores the data', () => {
    expect(run(['create']).status).toBe(0);
    const name = firstBackupName();

    // Simulate data loss / divergence after the backup
    writeFileSync(join(nodeDataDir, 'chaindata', 'block-1'), 'corrupted-data');
    writeFileSync(join(nodeDataDir, 'chaindata', 'block-2'), 'new-data');

    const res = run(['restore', name], { FORCE: '1' });
    expect(res.status, res.stderr + res.stdout).toBe(0);
    expect(res.stdout).toContain('Checksum verified');
    expect(readFileSync(join(nodeDataDir, 'chaindata', 'block-1'), 'utf8')).toBe('original-data');
  });

  it('restore refuses a backup whose archive does not match the stored checksum', () => {
    expect(run(['create']).status).toBe(0);
    const name = firstBackupName();

    // Corrupt the archive after creation
    writeFileSync(join(backupDir, `${name}.tar.gz`), 'tampered');

    const res = run(['restore', name], { FORCE: '1' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('Checksum mismatch');
    expect(readFileSync(join(nodeDataDir, 'chaindata', 'block-1'), 'utf8')).toBe('original-data');
  });
});
