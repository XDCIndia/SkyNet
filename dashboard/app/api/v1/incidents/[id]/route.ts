import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  assignIncidentRoles,
  isIncidentLifecycle,
  markStatusPagePrompted,
  shouldPromptStatusPage,
  transitionLifecycle,
  type IncidentRow,
} from '@/lib/incident-workflow';

// PATCH /api/v1/incidents/[id] — update incident status (protected)
//
// #645 — two modes:
//   Workflow mode (lifecycle / commander / comms_lead in body): drives the
//     declared → mitigating → resolved lifecycle, assigns incident-command
//     roles, records timeline events, auto-drafts the postmortem on resolve,
//     and reports whether the status page should be updated.
//   Legacy mode (status / resolution_notes): unchanged pre-#645 behavior.
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const incidentId = parseInt((await params).id);
  if (isNaN(incidentId)) {
    return NextResponse.json(
      { success: false, error: 'Invalid incident ID' },
      { status: 400 }
    );
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  const { status, resolution_notes, lifecycle, commander, comms_lead, actor } = body;

  // ─── Workflow mode (#645) ──────────────────────────────────────────────────
  if (lifecycle !== undefined || commander !== undefined || comms_lead !== undefined) {
    if (lifecycle !== undefined && (typeof lifecycle !== 'string' || !isIncidentLifecycle(lifecycle))) {
      return NextResponse.json(
        { success: false, error: 'Invalid lifecycle. Must be one of: declared, mitigating, resolved' },
        { status: 400 }
      );
    }
    for (const [field, value] of [['commander', commander], ['comms_lead', comms_lead]] as const) {
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return NextResponse.json(
          { success: false, error: `Invalid ${field}: must be a string or null` },
          { status: 400 }
        );
      }
    }

    const actorName = typeof actor === 'string' && actor.trim() ? actor.trim() : 'operator';

    try {
      let incident: IncidentRow | undefined;
      if (commander !== undefined || comms_lead !== undefined) {
        incident = await assignIncidentRoles(
          incidentId,
          { commander, commsLead: comms_lead },
          actorName,
        );
      }
      if (lifecycle !== undefined) {
        incident = await transitionLifecycle(incidentId, lifecycle, actorName);
      }
      if (!incident) {
        // Unreachable: the workflow branch requires at least one of the three
        // fields, and each op returns a row or throws.
        return NextResponse.json(
          { success: false, error: 'Incident not found' },
          { status: 404 }
        );
      }

      const statusPagePrompt = shouldPromptStatusPage(incident);
      if (statusPagePrompt) {
        await markStatusPagePrompted(incidentId);
      }

      return NextResponse.json({
        success: true,
        incident,
        statusPagePrompt,
      });
    } catch (error: any) {
      const msg: string = error?.message ?? 'Unknown error';
      if (msg.includes('not found')) {
        return NextResponse.json({ success: false, error: msg }, { status: 404 });
      }
      if (msg.includes('invalid lifecycle transition')) {
        return NextResponse.json({ success: false, error: msg }, { status: 400 });
      }
      console.error('Error updating incident workflow:', error);
      return NextResponse.json({ success: false, error: msg }, { status: 500 });
    }
  }

  // ─── Legacy mode (pre-#645 status updates) ─────────────────────────────────
  try {
    // Validate status
    const validStatuses = ['open', 'active', 'resolved', 'closed', 'escalated'];
    if (!status || !validStatuses.includes(status)) {
      return NextResponse.json(
        { success: false, error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` },
        { status: 400 }
      );
    }

    // Update incident
    const result = await query(
      `UPDATE skynet.incidents 
       SET status = $1,
           resolved_at = CASE WHEN $1 IN ('resolved', 'closed') THEN NOW() ELSE resolved_at END,
           resolution_notes = COALESCE($2, resolution_notes)
       WHERE id = $3
       RETURNING *`,
      [status, resolution_notes, incidentId]
    );

    if (result.rows.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Incident not found' },
        { status: 404 }
      );
    }

    console.log(`Incident ${incidentId} status updated to: ${status}`);

    return NextResponse.json({
      success: true,
      incident: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error updating incident:', error);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}

// DELETE /api/v1/incidents/[id] — delete incident (protected, admin only)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // Authenticate request
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  // Check if user has admin or wildcard permissions
  const { hasPermission, forbiddenResponse } = await import('@/lib/auth');
  if (!hasPermission(auth, 'admin') && !hasPermission(auth, '*')) {
    return forbiddenResponse('Admin permissions required to delete incidents');
  }

  try {
    const incidentId = parseInt((await params).id);
    if (isNaN(incidentId)) {
      return NextResponse.json(
        { success: false, error: 'Invalid incident ID' },
        { status: 400 }
      );
    }

    const result = await query(
      'DELETE FROM skynet.incidents WHERE id = $1 RETURNING *',
      [incidentId]
    );

    if (result.rows.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Incident not found' },
        { status: 404 }
      );
    }

    console.log(`Incident ${incidentId} deleted`);

    return NextResponse.json({
      success: true,
      message: 'Incident deleted successfully',
    });
  } catch (error: any) {
    console.error('Error deleting incident:', error);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
