import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest } from '@/lib/auth';
import { z } from 'zod';
import {
  ISSUE_SORT_BY_VALUES,
  ISSUE_SORT_ORDER_VALUES,
  DEFAULT_ISSUE_SORT_BY,
  DEFAULT_ISSUE_SORT_ORDER,
  buildIssuesOrderClause,
} from '@/lib/issues-query';

/**
 * #486 — strip ops-sensitive fields for anonymous callers (same optional-auth
 * pattern as /api/v1/nodes). Authed callers get the full row.
 */
function filterPublicIssueFields(row: any): any {
  const {
    diagnostics,
    solution_code,
    solution_description,
    node_ip,
    ...publicFields
  } = row;
  return publicFields;
}

const QuerySchema = z.object({
  status: z.enum(['open', 'investigating', 'resolved', 'ignored', 'all']).optional().default('all'),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
  nodeId: z.string().uuid().optional(),
  limit: z.coerce.number().min(1).max(1000).optional().default(100),
  sortBy: z.enum(ISSUE_SORT_BY_VALUES).optional().default(DEFAULT_ISSUE_SORT_BY),
  sortOrder: z.enum(ISSUE_SORT_ORDER_VALUES).optional().default(DEFAULT_ISSUE_SORT_ORDER),
});

async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  const isAuthenticated = auth.valid;

  const { searchParams } = new URL(request.url);
  
  const validationResult = QuerySchema.safeParse({
    status: searchParams.get('status') || 'all',
    severity: searchParams.get('severity') || undefined,
    nodeId: searchParams.get('nodeId') || undefined,
    limit: searchParams.get('limit') || '100',
    sortBy: searchParams.get('sortBy') || undefined,
    sortOrder: searchParams.get('sortOrder') || undefined,
  });

  if (!validationResult.success) {
    return NextResponse.json(
      { error: 'Invalid query parameters', details: validationResult.error.errors },
      { status: 400 }
    );
  }

  const { status, severity, nodeId, limit, sortBy, sortOrder } = validationResult.data;

  // Build query conditions
  const conditions: string[] = [];
  const params: any[] = [];
  let paramIndex = 1;

  if (status !== 'all') {
    conditions.push(`i.status = $${paramIndex++}`);
    params.push(status);
  }

  if (severity) {
    conditions.push(`i.severity = $${paramIndex++}`);
    params.push(severity);
  }

  if (nodeId) {
    conditions.push(`i.node_id = $${paramIndex++}`);
    params.push(nodeId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Add limit as last parameter
  params.push(limit);

  const query = `
    SELECT 
      i.id,
      i.node_id,
      i.node_name,
      i.type,
      i.severity,
      i.title,
      i.description,
      i.diagnostics,
      i.status,
      i.github_issue_url,
      i.github_pr_url,
      i.solution_code,
      i.solution_description,
      i.duplicate_of,
      i.occurrence_count,
      i.first_seen,
      i.last_seen,
      i.resolved_at,
      i.resolved_by,
      i.resolution_note,
      i.created_at,
      n.ipv4 as node_ip,
      n.client_type,
      n.client_version,
      n.role as node_role,
      -- #218 — duplicate_of references another issue (bigint), not a node (uuid).
      -- Resolve through that issue's node_id to get the duplicate's node name.
      (SELECT n.name
         FROM skynet.issues dup
         LEFT JOIN skynet.nodes n ON n.id = dup.node_id
         WHERE dup.id = i.duplicate_of) as duplicate_of_node_name
    FROM skynet.issues i
    LEFT JOIN skynet.nodes n ON i.node_id = n.id
    ${whereClause}
    ${buildIssuesOrderClause(sortBy, sortOrder)}
    LIMIT $${paramIndex}
  `;

  const issues = await queryAll(query, params);

  // Get summary counts
  const summaryQuery = `
    SELECT 
      COUNT(*) FILTER (WHERE status = 'open') as open_count,
      COUNT(*) FILTER (WHERE status = 'open' AND severity = 'critical') as critical_count,
      COUNT(*) FILTER (WHERE status = 'open' AND severity = 'high') as high_count,
      COUNT(*) FILTER (WHERE status = 'resolved') as resolved_count,
      COUNT(*) FILTER (WHERE status = 'ignored') as ignored_count
    FROM skynet.issues
  `;

  const summary = await queryAll(summaryQuery);

  const openCount = parseInt(summary[0]?.open_count || '0');
  const resolvedCount = parseInt(summary[0]?.resolved_count || '0');
  const ignoredCount = parseInt(summary[0]?.ignored_count || '0');

  return NextResponse.json({
    success: true,
    data: issues.map(issue => {
      const row = { ...issue, diagnostics: issue.diagnostics || {} };
      return isAuthenticated ? row : filterPublicIssueFields(row);
    }),
    summary: {
      open: openCount,
      critical: parseInt(summary[0]?.critical_count || '0'),
      high: parseInt(summary[0]?.high_count || '0'),
      resolved: resolvedCount,
      ignored: ignoredCount,
      total: openCount + resolvedCount + ignoredCount,
    },
  });
}

export const GET = withErrorHandling(getHandler);
