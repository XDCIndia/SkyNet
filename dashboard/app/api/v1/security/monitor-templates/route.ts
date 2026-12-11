/**
 * Security Monitor Template Library — Issue #687
 *
 * GET /api/v1/security/monitor-templates → list the curated library of
 * security monitor templates (lib/security-monitor-templates.ts). Dashboard
 * read requests are served without an API key, like /api/v1/clients/cves.
 *
 * POST /api/v1/security/monitor-templates → instantiate a template into a
 * live skynet.alert_rules row (authenticated — rule mutation is sensitive,
 * #186). Body: { templateId, name?, thresholdValue?, durationMinutes?,
 * severity?, nodeId?, isActive? }. Overrides are validated against the
 * template's bounds by instantiateMonitorTemplate() before any insert.
 */

import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  SECURITY_MONITOR_TEMPLATES,
  instantiateMonitorTemplate,
  type MonitorTemplateOverrides,
} from '@/lib/security-monitor-templates';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    return NextResponse.json({
      success: true,
      data: SECURITY_MONITOR_TEMPLATES,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: { templateId?: unknown } & MonitorTemplateOverrides;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }
    if (typeof body.templateId !== 'string' || body.templateId.trim().length === 0) {
      return NextResponse.json({ success: false, error: 'templateId is required' }, { status: 400 });
    }
    if (body.nodeId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.nodeId)) {
      return NextResponse.json({ success: false, error: 'nodeId must be a uuid' }, { status: 400 });
    }

    const result = instantiateMonitorTemplate(body.templateId, {
      name: body.name,
      thresholdValue: body.thresholdValue,
      durationMinutes: body.durationMinutes,
      severity: body.severity,
      nodeId: body.nodeId,
      isActive: body.isActive,
    });
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: 400 });
    }
    const payload = result.payload;

    // Insert mirroring /api/v1/alerts/rules: #668 columns are included only
    // when the template supplies them, so the route keeps working if
    // migration 149 has not been applied yet.
    const columns = [
      'name', 'description', 'node_id', 'condition_type',
      'threshold_value', 'duration_minutes', 'severity', 'is_active',
    ];
    const values: unknown[] = [
      payload.name,
      payload.description,
      payload.nodeId ?? null,
      payload.conditionType,
      payload.thresholdValue,
      payload.durationMinutes,
      payload.severity,
      payload.isActive,
    ];
    if (payload.restoreThresholdValue !== undefined) {
      columns.push('restore_threshold_value');
      values.push(payload.restoreThresholdValue);
    }
    if (payload.minBreachMinutes !== undefined) {
      columns.push('min_breach_minutes');
      values.push(payload.minBreachMinutes);
    }
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
    const ruleResult = await query(
      `INSERT INTO skynet.alert_rules
       (${columns.join(', ')})
       VALUES (${placeholders})
       RETURNING *`,
      values,
    );

    return NextResponse.json({ success: true, data: ruleResult.rows[0] }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
