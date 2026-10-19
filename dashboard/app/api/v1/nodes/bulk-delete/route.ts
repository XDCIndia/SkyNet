import { V1_DELETE_FOR_NODES_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { withTransaction } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, hasPermission } from '@/lib/auth';
import { withErrorHandling } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { auditLog, extractRequestMeta } from '@/services/audit-log';
import { z } from 'zod';

const BulkDeleteSchema = z.object({
  nodeIds: z.array(z.string().uuid()).min(1).max(100),
  confirm: z.boolean().refine(val => val === true, {
    message: 'Must confirm deletion',
  }),
});

/**
 * POST /api/v1/nodes/bulk-delete
 * Delete multiple nodes and all their associated data
 * Auth: Master API key or admin user
 */
async function postHandler(request: NextRequest) {
  // Auth check
  const auth = await authenticateRequest(request);
  if (!auth.valid || !hasPermission(auth, 'admin')) {
    return unauthorizedResponse('Admin access required for bulk delete');
  }

  // Validate body
  let body;
  try {
    body = await request.json();
    BulkDeleteSchema.parse(body);
  } catch (error: any) {
    return NextResponse.json(
      { error: 'Invalid request body', details: error.message },
      { status: 400 }
    );
  }

  const { nodeIds } = body;

  logger.info('Bulk delete request', { nodeIds, count: nodeIds.length });

  // Batched delete in a single transaction (#807). This used to loop 7
  // per-node DELETE statements (700 sequential round-trips for a 100-node
  // request) holding row/table locks the whole time. Now it's one batched
  // `= ANY($1::uuid[])` statement per table — same 7 tables, same order as
  // before (dependents first, skynet.nodes last: node_metrics/
  // peer_snapshots/incidents/issues/command_queue all cascade automatically
  // via their own FK, but api_keys.node_id has no ON DELETE action, so it
  // must be cleared before the nodes row or the final delete would violate
  // that FK) — but O(1) queries regardless of how many nodeIds were
  // requested instead of O(nodeIds.length).
  const results = await withTransaction(async (client) => {
    await client.query(V1_DELETE_FOR_NODES_SQL, [nodeIds]);
    await client.query('DELETE FROM skynet.peer_snapshots WHERE node_id = ANY($1::uuid[])', [nodeIds]);
    await client.query('DELETE FROM skynet.incidents WHERE node_id = ANY($1::uuid[])', [nodeIds]);
    await client.query('DELETE FROM skynet.issues WHERE node_id = ANY($1::uuid[])', [nodeIds]);
    await client.query('DELETE FROM skynet.command_queue WHERE node_id = ANY($1::uuid[])', [nodeIds]);
    await client.query('DELETE FROM skynet.api_keys WHERE node_id = ANY($1::uuid[])', [nodeIds]);

    const result = await client.query(
      'DELETE FROM skynet.nodes WHERE id = ANY($1::uuid[]) RETURNING id, name',
      [nodeIds]
    );

    // Postgres always returns uuid columns lowercased, but BulkDeleteSchema
    // (z.string().uuid()) accepts mixed-case UUIDs, and callers do send them.
    // Keying/looking up by the raw request-cased nodeId meant an uppercase
    // UUID's row was deleted (the DELETE itself is case-insensitive — uuid
    // is a normalized binary type) but the lookup below always missed,
    // reporting a successful delete as `errors: [{error: 'Node not found'}]`
    // and — because `deleted` stayed empty — skipping the audit-log entry
    // entirely. Normalize both sides to lowercase for the lookup.
    const deletedNames = new Map<string, string>(
      result.rows.map((row: any) => [String(row.id).toLowerCase(), row.name as string])
    );

    const deleted: Array<{ id: string; name: string }> = [];
    const errors: Array<{ id: string; error: string }> = [];
    // Dedup by normalized id: a caller repeating the same UUID (possibly in
    // a different case) in the request array must not double-count a single
    // deleted row into `deleted` twice.
    const seenIds = new Set<string>();
    for (const nodeId of nodeIds) {
      const key = nodeId.toLowerCase();
      if (seenIds.has(key)) {
        continue;
      }
      seenIds.add(key);

      const name = deletedNames.get(key);
      if (name !== undefined) {
        deleted.push({ id: nodeId, name });
      } else {
        errors.push({ id: nodeId, error: 'Node not found' });
      }
    }

    return { deleted, errors };
  });

  logger.info('Bulk delete completed', {
    deletedCount: results.deleted.length,
    errorCount: results.errors.length
  });

  // Audit trail (#812) — one entry per node actually deleted. Runs after the
  // transaction has already committed, so a broken audit write cannot undo
  // or fail the delete that already happened — that already-committed rows
  // are what makes fail-closed wrong here (#892): aborting would report
  // failure for deletes that already succeeded. auditLog() never throws; it
  // logs, raises a critical skynet.alerts row (deduped, so 75 failures page
  // once, not 75 times), and returns `{ ok }` so we can count and surface
  // any that failed instead of only logging them.
  const meta = extractRequestMeta(request, auth);
  const auditResults = await Promise.all(
    results.deleted.map((node) =>
      auditLog({
        actor: meta.actor,
        action: 'node.delete',
        targetType: 'node',
        targetId: node.id,
        targetName: node.name,
        metadata: { bulk: true, requestedCount: nodeIds.length },
        ipAddress: meta.ipAddress ?? undefined,
        userAgent: meta.userAgent ?? undefined,
      })
    )
  );
  const auditFailures = auditResults.filter((r) => !r.ok).length;
  if (auditFailures > 0) {
    logger.error('Bulk delete: audit log entries failed to record', {
      auditFailures,
      deletedCount: results.deleted.length,
    });
  }

  return NextResponse.json({
    success: true,
    deleted: results.deleted,
    errors: results.errors,
    summary: {
      total: nodeIds.length,
      deleted: results.deleted.length,
      failed: results.errors.length,
    },
    // #892: nodes above are already deleted regardless of this count — it
    // only flags how many are missing an audit-log entry (see alerts).
    ...(auditFailures > 0 ? { auditWarning: `${auditFailures} of ${results.deleted.length} deletions failed to record an audit log entry.` } : {}),
  });
}

export const POST = withErrorHandling(postHandler);
