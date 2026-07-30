/**
 * #884 — real-Postgres coverage for services/audit-log.ts.
 *
 * This is the direct, ongoing regression guard for #812: on the disposable
 * database (migrated to HEAD via the real runner, see setup/global-setup.ts)
 * `skynet.audit_log` exists (migration 225), so `auditLog()` must actually
 * land a row and `getAuditLog()` must read it back — not just "call
 * query() with SQL that looks right", which is all the mocked unit test at
 * __tests__/services/audit-log.test.ts can ever prove.
 *
 * The #812 CONTRAST — same helper, but with migration 225 deliberately
 * excluded so the table does not exist — lives in
 * regressions/issue-812-audit-log.integration.test.ts, on its own dedicated
 * disposable database (this file's shared database is always at head, per
 * global-setup.ts's contract for the rest of the tier).
 */

import { describe, it, expect } from 'vitest';
import { auditLog, auditLogTx, getAuditLog } from '@/services/audit-log';
import { query, withTransaction } from '@/lib/db';

function uniqueActor(label: string): string {
  return `itest-${label}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

describe('auditLog() against a real, fully-migrated Postgres schema (#884, guards #812)', () => {
  it('lands a real row in skynet.audit_log and reports ok: true', async () => {
    const actor = uniqueActor('write-ok');

    const result = await auditLog({
      actor,
      action: 'node.restart',
      targetType: 'node',
      targetId: 'node-integration-1',
      metadata: { reason: 'integration-test' },
    });

    expect(result).toEqual({ ok: true });

    const row = await query(
      `SELECT actor, action, target_type, target_id, metadata FROM skynet.audit_log WHERE actor = $1`,
      [actor]
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].action).toBe('node.restart');
    expect(row.rows[0].target_id).toBe('node-integration-1');
    // JSONB round-trips as a parsed object, not a string — this is exactly
    // the kind of thing a mocked `query()` can never verify, since the mock
    // never actually sends the value through Postgres's JSONB codec.
    expect(row.rows[0].metadata).toEqual({ reason: 'integration-test' });
  });

  it('does not raise a skynet.alerts failure row when the write succeeds', async () => {
    // The failure alert is deduped by action (not actor) via a fingerprint
    // like `audit-log-failure-peer.ban`, so a prior failing test elsewhere
    // in the run could leave one behind for a fingerprint this test also
    // uses. Clear it first so this test's own assertion is meaningful
    // regardless of run order.
    const fingerprint = 'audit-log-failure-peer.ban';
    await query(`DELETE FROM skynet.alerts WHERE fingerprint = $1`, [fingerprint]);

    const actor = uniqueActor('no-alert-on-success');
    const result = await auditLog({ actor, action: 'peer.ban', targetId: 'peer-1' });
    expect(result.ok).toBe(true);

    const after = await query(`SELECT 1 FROM skynet.alerts WHERE fingerprint = $1`, [fingerprint]);
    expect(after.rows).toHaveLength(0);
  });

  it('getAuditLog() reads back a written row with filters applied as real SQL', async () => {
    const actor = uniqueActor('read-back');
    await auditLog({ actor, action: 'alert.acknowledge', targetType: 'alert', targetId: '42' });

    const { entries, total } = await getAuditLog({ actor, action: 'alert.acknowledge' });
    expect(total).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.actor).toBe(actor);
    expect(entries[0]?.targetId).toBe('42');
  });

  it('auditLogTx() commits atomically with the caller\'s mutation inside the same transaction', async () => {
    const actor = uniqueActor('tx');
    // A real target row so the "mutation" side of the transaction is genuine,
    // not just the audit insert itself.
    const nodeName = `itest-node-${actor}`;
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO skynet.nodes (name, host, role) VALUES ($1, 'itest-host', 'fullnode')`,
        [nodeName]
      );
      await auditLogTx(client, { actor, action: 'node.create', targetName: nodeName });
    });

    const auditRow = await query(`SELECT 1 FROM skynet.audit_log WHERE actor = $1`, [actor]);
    const nodeRow = await query(`SELECT 1 FROM skynet.nodes WHERE name = $1`, [nodeName]);
    expect(auditRow.rows).toHaveLength(1);
    expect(nodeRow.rows).toHaveLength(1);
  });
});
