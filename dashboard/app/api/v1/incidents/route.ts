import { NextRequest, NextResponse } from 'next/server';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { query, withTransaction } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { env } from '@/lib/env';
import { decodeCursor, buildPage, invalidCursorResponse } from '@/lib/pagination';

// Zod schema for POST /api/v1/incidents body (#164)
const IncidentPayloadSchema = z.object({
  nodeId: z.string().uuid(),
  type: z.string().min(1),
  severity: z.enum(['critical', 'warning', 'info']),
  fingerprint: z.string().min(1),
  message: z.string().min(1),
  context: z.unknown().optional(),
  healAction: z.string().optional(),
  healSuccess: z.boolean().optional(),
});

type IncidentPayload = z.infer<typeof IncidentPayloadSchema>;

// Zod schema for GET query params
const IncidentsQuerySchema = z.object({
  nodeId: z.string().uuid().optional(),
  status: z.enum(['active', 'acknowledged', 'resolved', 'escalated']).optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// ---------------------------------------------------------------------------
// Playbook — loaded once at module startup (#290)
// Eliminates hardcoded /root/.openclaw path; uses PLAYBOOK_PATH env or a set
// of candidate paths following the same pattern as lib/name-resolver.ts.
// ---------------------------------------------------------------------------

function resolvePlaybookPath(): string {
  const candidates: string[] = [];

  // Explicit env override always wins
  if (env.PLAYBOOK_PATH) {
    candidates.push(env.PLAYBOOK_PATH);
  }

  // Relative to this source file (stable in dev + Next.js standalone builds)
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    candidates.push(path.resolve(__dirname, '../../../../../config/healing-playbook.json'));
  } catch {
    // CJS context — skip
  }

  // Relative to process.cwd() (local dev with cwd=dashboard/)
  candidates.push(path.resolve(process.cwd(), 'config', 'healing-playbook.json'));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Return last candidate; caller handles ENOENT gracefully
  // candidates always has at least the cwd-relative entry
  return candidates[candidates.length - 1] as string;
}

let _playbook: { playbook: any[] } | null = null;

function getPlaybook(): { playbook: any[] } | null {
  if (_playbook !== null) return _playbook;
  const playbookPath = resolvePlaybookPath();
  try {
    _playbook = JSON.parse(fs.readFileSync(playbookPath, 'utf8'));
  } catch {
    console.warn('[incidents] Playbook not found; escalation disabled. Set PLAYBOOK_PATH env to enable.');
    _playbook = { playbook: [] }; // empty — checkEscalation will always return false
  }
  return _playbook;
}

// ---------------------------------------------------------------------------

/**
 * #486 — strip ops-sensitive fields for anonymous callers (same optional-auth
 * pattern as /api/v1/nodes). Authed callers get the full row.
 */
function filterPublicIncidentFields(row: any): any {
  const {
    fingerprint,
    context,
    context_history,
    heal_action,
    heal_success,
    heal_attempts,
    ...publicFields
  } = row;
  return publicFields;
}

// GET /api/v1/incidents — list all incidents with filters
export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

    const { searchParams } = new URL(request.url);

    const queryParsed = IncidentsQuerySchema.safeParse({
      nodeId: searchParams.get('nodeId') ?? undefined,
      // #194 — no default. The DB enum is active|acknowledged|resolved; the prior
      // default of 'open' silently returned an empty list for every unfiltered call.
      status: searchParams.get('status') ?? undefined,
      severity: searchParams.get('severity') ?? undefined,
      limit: searchParams.get('limit') ?? undefined,
    });

    const rawCursor = searchParams.get('cursor');
    const decoded = rawCursor ? decodeCursor(rawCursor) : null;
    if (rawCursor && !decoded) return invalidCursorResponse();

    if (!queryParsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid query parameters', details: queryParsed.error.errors },
        { status: 400 }
      );
    }

    const { nodeId, status, severity, limit } = queryParsed.data;

    let sqlQuery = `
      SELECT
        i.*,
        i.last_seen::text AS cursor_key,
        n.name as node_name,
        n.client_type,
        n.network
      FROM skynet.incidents i
      LEFT JOIN skynet.nodes n ON i.node_id = n.id
      WHERE 1=1
    `;
    const params: unknown[] = [];
    let paramCount = 1;

    if (nodeId) {
      sqlQuery += ` AND i.node_id = $${paramCount}`;
      params.push(nodeId);
      paramCount++;
    }

    if (status) {
      sqlQuery += ` AND i.status = $${paramCount}`;
      params.push(status);
      paramCount++;
    }

    if (severity) {
      sqlQuery += ` AND i.severity = $${paramCount}`;
      params.push(severity);
      paramCount++;
    }

    if (decoded) {
      // Keyset on (last_seen, id) — matches ORDER BY below (#1151)
      sqlQuery += ` AND (i.last_seen, i.id) < ($${paramCount}::timestamptz, $${paramCount + 1}::bigint)`;
      params.push(decoded.sortKey, decoded.id);
      paramCount += 2;
    }

    sqlQuery += ` ORDER BY i.last_seen DESC, i.id DESC LIMIT $${paramCount}`;
    params.push(limit + 1);

    const result = await query(sqlQuery, params);

    const page = buildPage(result.rows, limit, (r: any) => ({ sortKey: r.cursor_key, id: r.id }));
    const clean = page.items.map(({ cursor_key: _k, ...row }: any) => row);
    const rows = isAuthenticated ? clean : clean.map(filterPublicIncidentFields);

    return NextResponse.json({
      success: true,
      incidents: rows,
      count: rows.length,
      next_cursor: page.nextCursor,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error fetching incidents:', error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}

// POST /api/v1/incidents — create/update incident (dedup by fingerprint) (protected)
export async function POST(request: NextRequest) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  // Parse and validate body with zod (#164) — done *before* opening a
  // transaction. #818: the previous implementation called `pool.connect()`
  // up front and returned early on a JSON-parse or validation failure
  // without ever calling `client.release()` — a real per-request connection
  // leak on every malformed POST (invalid JSON, or a body failing
  // IncidentPayloadSchema, e.g. a bad nodeId/severity). That leaked
  // connection was held by this ad-hoc pool for the life of the process.
  let payload: IncidentPayload;
  try {
    const rawBody: unknown = await request.json();
    const bodyParsed = IncidentPayloadSchema.safeParse(rawBody);
    if (!bodyParsed.success) {
      return NextResponse.json(
        { success: false, error: 'Validation failed', details: bodyParsed.error.errors },
        { status: 400 }
      );
    }
    payload = bodyParsed.data;
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  try {
    const { incident, escalationNeeded, wasCreated } = await withTransaction(async (client: PoolClient) => {
      // Check for existing open incident with same fingerprint
      const existingResult = await client.query(
        `SELECT * FROM skynet.incidents
         WHERE fingerprint = $1 AND status IN ('open', 'active') AND node_id = $2
         ORDER BY first_seen DESC LIMIT 1`,
        [payload.fingerprint, payload.nodeId]
      );

      const wasCreated = existingResult.rows.length === 0;
      let incident: any;

      if (!wasCreated) {
        // Update existing incident
        const existing = existingResult.rows[0];
        const newOccurrenceCount = existing.occurrence_count + 1;

        // Append to context_history
        const contextHistory = existing.context_history || [];
        contextHistory.push({
          timestamp: new Date().toISOString(),
          context: payload.context,
          healAction: payload.healAction,
          healSuccess: payload.healSuccess,
        });

        const updateResult = await client.query(
          `UPDATE skynet.incidents
           SET occurrence_count = $1,
               last_seen = NOW(),
               context = $2,
               context_history = $3,
               heal_action = $4,
               heal_success = $5,
               heal_attempts = heal_attempts + 1,
               message = $6
           WHERE id = $7
           RETURNING *`,
          [
            newOccurrenceCount,
            JSON.stringify(payload.context),
            JSON.stringify(contextHistory),
            payload.healAction,
            payload.healSuccess,
            payload.message,
            existing.id,
          ]
        );

        incident = updateResult.rows[0];

        console.log(`Incident ${incident.id} updated: occurrence_count=${newOccurrenceCount}`);
      } else {
        // Create new incident
        // #207-followup — schema check constraint accepts active|acknowledged|resolved,
        // not 'open'. Use 'active' for newly-detected incidents.
        const insertResult = await client.query(
          `INSERT INTO skynet.incidents (
            node_id, type, severity, fingerprint, message, context,
            occurrence_count, first_seen, last_seen, status,
            heal_action, heal_success, heal_attempts, context_history,
            title, description
           )
           VALUES ($1, $2, $3, $4, $5, $6, 1, NOW(), NOW(), 'active', $7, $8, 0, '[]'::jsonb, $9, $10)
           RETURNING *`,
          [
            payload.nodeId,
            payload.type,
            payload.severity,
            payload.fingerprint,
            payload.message,
            JSON.stringify(payload.context),
            payload.healAction || 'none',
            payload.healSuccess || false,
            payload.message.substring(0, 200), // title
            payload.message, // description
          ]
        );

        incident = insertResult.rows[0];

        console.log(`New incident created: ${incident.id} (${payload.type})`);
      }

      // Check if escalation threshold reached
      const escalationNeeded = await checkEscalation(incident);

      if (escalationNeeded) {
        console.log(`Incident ${incident.id} needs escalation to GitHub`);
        // Trigger GitHub escalation (will be handled by separate endpoint or async process)
        // For now, just mark it
        await client.query(
          `UPDATE skynet.incidents SET status = 'escalated' WHERE id = $1`,
          [incident.id]
        );
        incident.status = 'escalated';
      }

      return { incident, escalationNeeded, wasCreated };
    });

    // #645 — best-effort workflow capture after commit: seed the timeline
    // (declared + node state), pull in related alerts, and flag whether the
    // operator should be prompted to update the public status page. Never
    // fails the ingest path (migration 158 may not be applied yet).
    const { tryWorkflowCapture } = await import('@/lib/incident-workflow');
    const statusPagePrompt = await tryWorkflowCapture(incident.id, wasCreated);

    return NextResponse.json({
      success: true,
      incident,
      action: wasCreated ? 'created' : 'updated',
      escalationNeeded,
      statusPagePrompt,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error processing incident:', error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}

// Check if incident needs escalation based on playbook rules (#290)
async function checkEscalation(incident: any): Promise<boolean> {
  try {
    const playbook = getPlaybook();
    if (!playbook || playbook.playbook.length === 0) return false;

    // Find matching playbook entry
    const playbookEntry = playbook.playbook.find((entry: any) =>
      incident.type === entry.id ||
      (entry.pattern && incident.message.toLowerCase().includes(entry.pattern.toLowerCase()))
    );

    if (!playbookEntry || !playbookEntry.escalate) {
      return false;
    }

    const escalate = playbookEntry.escalate;

    // Check immediate escalation
    if (escalate.immediately) {
      return true;
    }

    // Check after_failures threshold
    if (escalate.after_failures && incident.heal_attempts >= escalate.after_failures) {
      return true;
    }

    // Check after_occurrences threshold
    if (escalate.after_occurrences && incident.occurrence_count >= escalate.after_occurrences) {
      return true;
    }

    return false;
  } catch (error) {
    console.error('Error checking escalation:', error);
    return false;
  }
}

// PATCH /api/v1/incidents — update incident status (auth required)
// Ported from legacy /api/incidents (#513) so callers can migrate off it.
export async function PATCH(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    const body = await request.json();
    const { id, status, resolution } = body;

    if (!id || !status) {
      return NextResponse.json(
        { error: 'Missing required fields: id, status' },
        { status: 400 }
      );
    }

    const validStatuses = ['active', 'acknowledged', 'resolved'];
    if (!validStatuses.includes(status)) {
      return NextResponse.json(
        { error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` },
        { status: 400 }
      );
    }

    let updateClause = 'status = $2';
    const params: (string | null)[] = [id, status];

    if (status === 'resolved') {
      updateClause += ', resolved_at = NOW()';
    }

    if (resolution) {
      params.push(resolution);
      updateClause += `, description = COALESCE(description, '') || E'\n\nResolution: ' || $${params.length}`;
    }

    const result = await query(
      `UPDATE skynet.incidents SET ${updateClause} WHERE id = $1 RETURNING *`,
      params
    );

    if (result.rowCount === 0) {
      return NextResponse.json(
        { error: 'Incident not found' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      incident: result.rows[0],
      message: 'Incident updated successfully',
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error updating incident:', error);
    return NextResponse.json(
      { success: false, error: msg },
      { status: 500 }
    );
  }
}
