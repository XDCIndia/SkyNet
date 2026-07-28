import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST as errorsPOST } from '@/app/api/v1/nodes/[id]/errors/route';
import { POST as incidentsGithubPOST } from '@/app/api/v1/incidents/github/route';
import {
  createMockRequest,
  mockQuery,
  mockWithTransaction,
  mockPgPool,
} from '@/lib/test-utils';

// #442: both POST handlers used to interpolate attacker-controlled data into
// shell strings (`execAsync`/`execSync`) with no auth at all → unauthenticated
// RCE as the dashboard user. The fix (auth gate + execFile/execFileSync with
// argv arrays) is locked in by these tests.

const MASTER_KEY = 'test_master_key_12345'; // API_KEYS env from test-utils
const MASTER_HEADER = { Authorization: `Bearer ${MASTER_KEY}` };

const childProc = vi.hoisted(() => ({
  execFileAsync: vi.fn(), // stands in for promisify(execFile)
  execFileSync: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile: any = vi.fn();
  // Route modules call promisify(execFile) at import time — the custom symbol
  // must be present on the mock before that happens.
  execFile[Symbol.for('nodejs.util.promisify.custom')] = childProc.execFileAsync;
  return {
    ...actual,
    exec: vi.fn(),
    execSync: vi.fn(),
    execFile,
    execFileSync: childProc.execFileSync,
  };
});

const SHELL_PAYLOAD = 'pwned-`id`-$(id)-`touch /tmp/skynet-442-pwned`';

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockResolvedValue({ rows: [] });
  mockPgPool.query.mockResolvedValue({ rows: [] });
  mockPgPool.connect.mockResolvedValue(mockPgPool as any);
});

describe('POST /api/v1/nodes/[id]/errors (#442)', () => {
  it('rejects unauthenticated requests with 401 before touching any process', async () => {
    const res = await errorsPOST(
      createMockRequest('POST', 'http://localhost/api/v1/nodes/node-1/errors', {
        body: { type: 'crash', errorMessage: SHELL_PAYLOAD },
      }),
      { params: Promise.resolve({ id: 'node-1' }) }
    );
    expect(res.status).toBe(401);
    expect(childProc.execFileAsync).not.toHaveBeenCalled();
    expect(childProc.execFileSync).not.toHaveBeenCalled();
  });

  it('rejects a node-scoped key that belongs to a different node with 403', async () => {
    // authenticateRequest: api_keys lookup + last_used_at touch
    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: 'node-other', permissions: ['errors'] }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await errorsPOST(
      createMockRequest('POST', 'http://localhost/api/v1/nodes/node-1/errors', {
        headers: { Authorization: 'Bearer xdc_node_scoped_key' },
        body: { type: 'crash', errorMessage: SHELL_PAYLOAD },
      }),
      { params: Promise.resolve({ id: 'node-1' }) }
    );
    expect(res.status).toBe(403);
    expect(childProc.execFileAsync).not.toHaveBeenCalled();
  });

  it('passes shell metacharacters to gh verbatim as argv elements (no shell)', async () => {
    // node lookup, then hasExistingError dedupe lookup
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'node-1', name: `evil-${SHELL_PAYLOAD}`, client_type: 'geth' }] })
      .mockResolvedValueOnce({ rows: [] });
    childProc.execFileAsync
      .mockResolvedValueOnce({ stdout: '/usr/bin/gh\n', stderr: '' }) // which gh
      .mockResolvedValueOnce({ stdout: 'https://github.com/AnilChinchawale/go-ethereum/issues/7\n', stderr: '' });
    mockWithTransaction.mockImplementation(async (cb: any) =>
      cb({ query: vi.fn().mockResolvedValue({ rows: [{ id: 1, created_at: '2026-01-01T00:00:00Z' }] }) })
    );

    const res = await errorsPOST(
      createMockRequest('POST', 'http://localhost/api/v1/nodes/node-1/errors', {
        headers: MASTER_HEADER,
        body: { type: 'crash', blockNumber: 123, errorMessage: SHELL_PAYLOAD },
      }),
      { params: Promise.resolve({ id: 'node-1' }) }
    );
    expect(res.status).toBe(201);

    expect(childProc.execFileAsync).toHaveBeenCalledTimes(2);
    const [bin, argv] = childProc.execFileAsync.mock.calls[1] as any[];
    expect(bin).toBe('gh');
    expect(Array.isArray(argv)).toBe(true);
    // Payload survives verbatim inside --title/--body argv elements — it is
    // data, never re-parsed by a shell.
    const title = argv[argv.indexOf('--title') + 1];
    const body = argv[argv.indexOf('--body') + 1];
    expect(title).toContain(SHELL_PAYLOAD);
    expect(body).toContain(SHELL_PAYLOAD);
  });
});

describe('POST /api/v1/incidents/github (#442)', () => {
  const maliciousIncident = {
    id: 42,
    type: 'fork_detected',
    severity: 'critical',
    message: `Fork detected ${SHELL_PAYLOAD}`,
    fingerprint: `fork-123-${SHELL_PAYLOAD}`,
    occurrence_count: 2,
    first_seen: '2026-01-01T00:00:00Z',
    last_seen: '2026-01-01T01:00:00Z',
    context: {},
    heal_action: null,
    heal_success: false,
    heal_attempts: 0,
    node_name: 'node-1',
    client_type: 'geth',
    network: 'mainnet',
    version: 'v1',
  };

  it('rejects unauthenticated requests with 401 before touching any process', async () => {
    const res = await incidentsGithubPOST(
      createMockRequest('POST', 'http://localhost/api/v1/incidents/github', {
        body: { incidentId: 42 },
      })
    );
    expect(res.status).toBe(401);
    expect(childProc.execFileSync).not.toHaveBeenCalled();
  });

  it('passes a malicious incident fingerprint to gh verbatim as an argv element', async () => {
    // #818: /api/v1/incidents/github was migrated off its own ad-hoc pool to
    // the shared query() helper from '@/lib/db', which routes through
    // mockQuery rather than the raw pg pool mock.
    mockQuery.mockResolvedValue({ rows: [maliciousIncident] });
    childProc.execFileSync
      .mockReturnValueOnce('[]') // gh issue list --search <fingerprint>
      .mockReturnValueOnce('https://github.com/AnilChinchawale/go-ethereum/issues/42\n'); // gh issue create

    const res = await incidentsGithubPOST(
      createMockRequest('POST', 'http://localhost/api/v1/incidents/github', {
        headers: MASTER_HEADER,
        body: { incidentId: 42 },
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.action).toBe('created');

    expect(childProc.execFileSync).toHaveBeenCalledTimes(2);
    for (const call of childProc.execFileSync.mock.calls) {
      expect(call[0]).toBe('gh');
      expect(Array.isArray(call[1])).toBe(true);
    }
    const searchArgv = childProc.execFileSync.mock.calls[0][1] as string[];
    expect(searchArgv[searchArgv.indexOf('--search') + 1]).toBe(maliciousIncident.fingerprint);
    // Title embedding the attacker blockHash is a plain argv element too.
    const createArgv = childProc.execFileSync.mock.calls[1][1] as string[];
    expect(createArgv[createArgv.indexOf('--title') + 1]).toContain(SHELL_PAYLOAD.substring(0, 20));
  });
});

describe('route source guard (#442)', () => {
  it('neither route invokes a shell (exec/execSync/execAsync)', async () => {
    const fs = await import('fs');
    const path = await import('path');
    for (const rel of [
      'app/api/v1/nodes/[id]/errors/route.ts',
      'app/api/v1/incidents/github/route.ts',
    ]) {
      const src = fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');
      // No bare exec(/execSync(/execAsync( calls — only execFile/execFileSync.
      expect(src, rel).not.toMatch(/\bexec(Sync|Async)?\s*\(/);
    }
  });
});
