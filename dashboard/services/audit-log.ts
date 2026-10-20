/**
 * Audit Log — Issue #49
 *
 * Logs every admin action (restart, config change, peer inject, …) with a
 * timestamp, actor identity, action name, and target resource.
 *
 * Routes (registered in app/api/v2/audit/):
 *   GET  /api/v2/audit          → paginated log with filters
 *
 * Usage:
 *   import { auditLog } from '@/services/audit-log';
 *   await auditLog({ actor: req.user, action: 'node.restart', target: nodeId });
 *
 * ── Issue #892 ───────────────────────────────────────────────────────────
 * Until this fix, a failed audit write was invisible: caught, logged, and
 * otherwise ignored. That is the exact mechanism that let #812 ship a fully
 * non-functional audit trail for weeks (migration 225's table did not exist
 * and nothing noticed). The table now exists, but the mechanism was
 * unchanged, so this file adds two things:
 *
 *  1. `auditLog()` now returns an `AuditLogResult` instead of `void`, so a
 *     caller that wants to surface a degraded audit trail to the operator
 *     (without aborting an action that has already committed) can check
 *     `.ok`. Callers that ignore the return value keep today's behavior.
 *  2. Every failure — including "table does not exist" — now also raises a
 *     critical row directly in skynet.alerts (best-effort, deduped by
 *     action so a batch of failures pages once, not N times), the same
 *     "loud alert, never a silent .catch()" pattern #844 established for
 *     lib/job-monitor.ts. A log line nobody reads is not a signal; #844
 *     proved that for this exact codebase.
 *
 * For call sites whose primary mutation is a single statement that has not
 * yet committed (alert acknowledge/resolve, peer ban/unban), use
 * `auditLogTx()` inside the same `withTransaction()` as the mutation: it
 * rethrows on failure so the whole transaction — mutation included — rolls
 * back. That is genuine fail-closed with no risk of the audit row diverging
 * from reality, because nothing committed either way.
 *
 * For call sites where the privileged action is already irreversible by the
 * time `auditLog()` runs (node delete/bulk-delete run audit after their
 * `withTransaction()` commits, per #807/#843; peer inject has already fired
 * `admin_addPeer` against fleet RPC endpoints), aborting here would report
 * failure for an action that already succeeded — a worse lie than a missing
 * audit row. Those sites use best-effort `auditLog()` and surface `.ok` in
 * the response so the failure is visible to the caller, in addition to the
 * alert.
 */

import { createHash } from 'crypto';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

/** Minimal shape both `pg.Pool` (via lib/db `query`) and a `pg.PoolClient`
 *  (inside `withTransaction`) satisfy — lets `auditLogTx` run the same
 *  INSERT against either. */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type AuditAction =
  | 'node.restart'
  | 'node.stop'
  | 'node.start'
  | 'node.delete'
  | 'node.archive'
  | 'node.restore'
  | 'node.create'
  | 'node.config.update'
  | 'peer.inject'
  | 'peer.ban'
  | 'peer.unban'
  | 'alert.acknowledge'
  | 'alert.resolve'
  | 'alert.create'
  | 'incident.create'
  | 'incident.resolve'
  | 'retention.update'
  | 'user.login'
  | 'user.logout'
  | string; // allow arbitrary actions

export interface AuditEntry {
  id: number;
  actor: string;
  action: AuditAction;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
}

export interface AuditLogFilter {
  actor?: string;
  action?: AuditAction;
  targetType?: string;
  targetId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Write — append a new audit entry
// ─────────────────────────────────────────────────────────────────────────────

export interface AuditLogOpts {
  actor: string;
  action: AuditAction;
  targetType?: string;
  targetId?: string;
  targetName?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

export interface AuditLogResult {
  ok: boolean;
  /** Present when ok === false. */
  error?: Error;
}

function buildInsert(opts: AuditLogOpts): { text: string; params: unknown[] } {
  return {
    text: `INSERT INTO skynet.audit_log
         (actor, action, target_type, target_id, target_name, metadata, ip_address, user_agent, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
    params: [
      opts.actor,
      opts.action,
      opts.targetType ?? null,
      opts.targetId ?? null,
      opts.targetName ?? null,
      opts.metadata ? JSON.stringify(opts.metadata) : null,
      opts.ipAddress ?? null,
      opts.userAgent ?? null,
    ],
  };
}

/**
 * #892: make a failed audit write impossible to miss. Fires a critical,
 * best-effort row directly into skynet.alerts — same table/shape and same
 * "always log the double-fault, never swallow it" discipline #844 put in
 * lib/job-monitor.ts's raiseFailureAlert. Deduped by action (not actor/
 * target) via the partial unique index on (fingerprint) WHERE status =
 * 'active' (migration 038/113): a bulk-delete of 75 nodes hitting a dead
 * audit_log table pages on-call once, not 75 times. The row shows up
 * wherever GET /api/v1/alerts/active already surfaces alerts (dashboard bell
 * icon, alerts page) — a dashboard-visible signal, not just a log line
 * nobody reads. It stays active until someone acknowledges/resolves it,
 * same as any other alert; this module does not auto-resolve it.
 */
function raiseAuditFailureAlert(opts: { action: AuditAction; actor: string }, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ('critical', $1, $2, 'active', $3, NOW())
     ON CONFLICT (fingerprint) WHERE status = 'active' AND fingerprint IS NOT NULL
     DO NOTHING`,
    [
      `Audit log write failed: ${opts.action}`,
      `auditLog() failed to record "${opts.action}" by ${opts.actor}: ${message}. ` +
        `The privileged action itself was not blocked by this failure — see #892.`,
      `audit-log-failure-${opts.action}`,
    ]
  ).catch((alertErr) => {
    // Double fault (e.g. the whole DB is down, not just the table): there is
    // nowhere left to signal but the log. This is the one place a bare log
    // line is acceptable, because there is no further fallback to reach for.
    logger.error('[AuditLog] Failed to raise audit-failure alert (double fault)', {
      alertErr,
      action: opts.action,
      actor: opts.actor,
    });
  });
}

/**
 * Best-effort audit write. Never throws — appropriate for call sites where
 * the privileged action already committed (or already happened, for
 * non-DB side effects like an RPC call) before this runs, so aborting here
 * cannot undo it and would only misreport success as failure. Failure is
 * still made visible: logged, alerted (raiseAuditFailureAlert), and
 * returned as `{ ok: false }` so the caller can choose to surface a warning
 * in its response.
 */
export async function auditLog(opts: AuditLogOpts): Promise<AuditLogResult> {
  try {
    const { text, params } = buildInsert(opts);
    await query(text, params);
    return { ok: true };
  } catch (err: any) {
    // Table may not exist yet — still alert (this is exactly the #812
    // failure mode), but log at `warn` since it's an expected-shape
    // deployment-ordering issue rather than an unexpected runtime error.
    if (err.message?.includes('does not exist')) {
      logger.warn('[AuditLog] audit_log table does not exist; skipping', {
        actor: opts.actor,
        action: opts.action,
      });
    } else {
      logger.error('[AuditLog] Failed to write audit entry', { err, opts });
    }
    raiseAuditFailureAlert({ action: opts.action, actor: opts.actor }, err);
    return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/**
 * Transactional audit write for call sites whose primary mutation is a
 * single statement that has not committed yet (alert acknowledge/resolve,
 * peer ban/unban). Pass the same `PoolClient` used for the mutation inside
 * `withTransaction()`. Unlike `auditLog()`, this THROWS on failure — the
 * caller's transaction then rolls back the mutation along with it, so the
 * audit row and the state change can never diverge. Still raises the same
 * alert as the best-effort path before rethrowing, so a fail-closed refusal
 * is just as visible as a fail-open one.
 */
export async function auditLogTx(client: Queryable, opts: AuditLogOpts): Promise<void> {
  try {
    const { text, params } = buildInsert(opts);
    await client.query(text, params);
  } catch (err: any) {
    raiseAuditFailureAlert({ action: opts.action, actor: opts.actor }, err);
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read — paginated query with filters
// ─────────────────────────────────────────────────────────────────────────────

export async function getAuditLog(filter: AuditLogFilter = {}): Promise<{
  entries: AuditEntry[];
  total: number;
}> {
  const {
    actor,
    action,
    targetType,
    targetId,
    from,
    to,
    limit = 50,
    offset = 0,
  } = filter;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (actor) {
    params.push(`%${actor}%`);
    conditions.push(`actor ILIKE $${params.length}`);
  }
  if (action) {
    params.push(action);
    conditions.push(`action = $${params.length}`);
  }
  if (targetType) {
    params.push(targetType);
    conditions.push(`target_type = $${params.length}`);
  }
  if (targetId) {
    params.push(targetId);
    conditions.push(`target_id = $${params.length}`);
  }
  if (from) {
    params.push(from);
    conditions.push(`created_at >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    conditions.push(`created_at <= $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Bind limit/offset as numbered parameters to keep them out of the SQL text (#356).
  const dataParams = [...params, limit, offset];

  try {
    const [dataResult, countResult] = await Promise.all([
      query(
        `SELECT id, actor, action, target_type, target_id, target_name,
                metadata, ip_address, user_agent, created_at
           FROM skynet.audit_log
         ${whereClause}
          ORDER BY created_at DESC
          LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
        dataParams
      ),
      query(
        `SELECT COUNT(*) AS total FROM skynet.audit_log ${whereClause}`,
        params
      ),
    ]);

    const entries: AuditEntry[] = dataResult.rows.map((row: any) => ({
      id: Number(row.id),
      actor: String(row.actor),
      action: String(row.action) as AuditAction,
      targetType: row.target_type ?? null,
      targetId: row.target_id ?? null,
      targetName: row.target_name ?? null,
      metadata: row.metadata ?? null,
      ipAddress: row.ip_address ?? null,
      userAgent: row.user_agent ?? null,
      createdAt: new Date(row.created_at),
    }));

    return {
      entries,
      total: Number(countResult.rows[0]?.total ?? 0),
    };
  } catch (err: any) {
    if (err.message?.includes('does not exist')) {
      return { entries: [], total: 0 };
    }
    logger.error('[AuditLog] getAuditLog error', { err });
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Middleware helper — extract actor / IP from a Next.js Request
// ─────────────────────────────────────────────────────────────────────────────

export function extractRequestMeta(
  req: Request,
  // Issue #815: when the caller authenticated via an RBAC SSO session
  // (lib/auth.ts authenticateRequest → AuthResult.rbacIdentity), attribute
  // the audit entry to their email instead of a hashed-credential fallback.
  // Optional and additive — every existing call site that passes only
  // `req` keeps today's hashed-actor behavior unchanged.
  authResult?: { rbacIdentity?: { email: string } }
): {
  actor: string;
  ipAddress: string | null;
  userAgent: string | null;
} {
  const ipAddress =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    req.headers.get('x-real-ip') ??
    null;

  const userAgent = req.headers.get('user-agent') ?? null;

  if (authResult?.rbacIdentity?.email) {
    return { actor: `rbac:${authResult.rbacIdentity.email}`, ipAddress, userAgent };
  }

  // Identify the actor by a short hash of the credential — never persist any
  // prefix of the raw secret in the (readable) audit log.
  const fp = (secret: string) => createHash('sha256').update(secret).digest('hex').slice(0, 12);
  const apiKey = req.headers.get('x-api-key');
  const authHeader = req.headers.get('authorization');
  const actor =
    apiKey
      ? `api-key:${fp(apiKey)}`
      : authHeader
      ? `bearer:${fp(authHeader)}`
      : 'anonymous';

  return { actor, ipAddress, userAgent };
}
