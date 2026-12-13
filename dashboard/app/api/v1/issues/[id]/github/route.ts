import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { z } from 'zod';
import { createGitHubIssue, ISSUES_REPO } from '@/lib/github';

/**
 * POST /api/v1/issues/[id]/github — create a GitHub issue for an existing
 * incident (#102 deliverable 3, defect #231).
 *
 * Before this route existed, the Issues page only ever *rendered* a link
 * when `github_issue_url` was already set — there was no way to create one
 * for an incident that didn't have it, which is exactly the silent-no-op
 * defect #231 was filed for. This mirrors the escalation already done
 * automatically in app/api/v1/issues/report/route.ts, but on demand for an
 * issue that already exists, using the row's own stored diagnostics and
 * solution fields rather than the report-time payload.
 */

const ParamsSchema = z.object({
  id: z.string().regex(/^\d+$/, 'Issue ID must be numeric'),
});

function formatGitHubIssueBody(issue: any, nodeInfo: any): string {
  const diagnostics = issue.diagnostics || {};

  let body = `## Automated Issue Report

**Node:** ${issue.node_name || issue.node_id}
**IP:** ${nodeInfo?.ipv4 || 'Unknown'}
**Client Type:** ${diagnostics.clientType || nodeInfo?.client_type || 'Unknown'}
**Client Version:** ${diagnostics.clientVersion || nodeInfo?.client_version || 'Unknown'}

---

### Issue Details

| Field | Value |
|-------|-------|
| **Type** | ${issue.type} |
| **Severity** | ${issue.severity} |
| **Status** | ${issue.status} |
| **Occurrences** | ${issue.occurrence_count} |
| **First Seen** | ${new Date(issue.first_seen).toISOString()} |
| **Last Seen** | ${new Date(issue.last_seen).toISOString()} |
| **Reported** | ${new Date().toISOString()} |

### Diagnostics

| Metric | Value |
|--------|-------|
| Block Height | ${diagnostics.blockHeight ?? 'N/A'} |
| Peer Count | ${diagnostics.peerCount ?? 'N/A'} |
| CPU Usage | ${diagnostics.cpuPercent ? `${diagnostics.cpuPercent}%` : 'N/A'} |
| Memory Usage | ${diagnostics.memoryPercent ? `${diagnostics.memoryPercent}%` : 'N/A'} |
| Disk Usage | ${diagnostics.diskPercent ? `${diagnostics.diskPercent}%` : 'N/A'} |
| RPC Latency | ${diagnostics.rpcLatencyMs ? `${diagnostics.rpcLatencyMs}ms` : 'N/A'} |

### Description

${issue.description || 'No description provided.'}

### Recent Errors

`;

  if (diagnostics.recentErrors && diagnostics.recentErrors.length > 0) {
    diagnostics.recentErrors.forEach((err: string) => {
      body += `- \`\`\`${err}\`\`\`\n`;
    });
  } else {
    body += '_No recent errors captured._\n';
  }

  if (issue.solution_description || issue.solution_code) {
    body += `\n---\n\n### Suggested Solution\n\n`;
    if (issue.solution_description) {
      body += `${issue.solution_description}\n\n`;
    }
    if (issue.solution_code) {
      body += `### Solution Script\n\n<details>\n<summary>View Script</summary>\n\n\`\`\`bash\n${issue.solution_code}\n\`\`\`\n\n</details>\n`;
    }
  }

  body += `\n---\n\n> Detected by **XDC SkyNet** monitoring · issue #${issue.id} · [Dashboard](https://xdc.openscan.ai)\n`;

  return body;
}

async function postHandler(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;
  const validationResult = ParamsSchema.safeParse({ id });
  if (!validationResult.success) {
    return NextResponse.json({ error: 'Invalid issue ID' }, { status: 400 });
  }
  const validatedId = validationResult.data.id;

  const issueResult = await queryAll(
    `SELECT i.id, i.node_id, i.node_name, i.type, i.severity, i.title, i.description,
            i.diagnostics, i.status, i.github_issue_url, i.solution_code, i.solution_description,
            i.occurrence_count, i.first_seen, i.last_seen,
            n.ipv4, n.client_type, n.client_version
       FROM skynet.issues i
       LEFT JOIN skynet.nodes n ON n.id = i.node_id
      WHERE i.id = $1`,
    [validatedId]
  );

  if (issueResult.length === 0) {
    return NextResponse.json({ error: 'Issue not found' }, { status: 404 });
  }

  const issue = issueResult[0];

  if (issue.github_issue_url) {
    return NextResponse.json(
      {
        success: true,
        data: { githubIssueUrl: issue.github_issue_url, alreadyExists: true },
      },
      { status: 409 }
    );
  }

  const nodeInfo = { ipv4: issue.ipv4, client_type: issue.client_type, client_version: issue.client_version };
  const title = `[${String(issue.severity).toUpperCase()}] ${issue.title} - ${issue.node_name || issue.node_id}`;
  const body = formatGitHubIssueBody(issue, nodeInfo);
  const labels = ['manual-report', issue.severity, issue.type].filter(Boolean);

  const githubIssueUrl = createGitHubIssue(ISSUES_REPO, title, body, labels);

  if (!githubIssueUrl) {
    logger.error(`Failed to create GitHub issue for issue ${validatedId} via gh CLI`);
    return NextResponse.json(
      { error: 'Failed to create GitHub issue. The gh CLI may be unauthenticated or unavailable on the server.' },
      { status: 502 }
    );
  }

  await queryAll(`UPDATE skynet.issues SET github_issue_url = $1 WHERE id = $2`, [githubIssueUrl, validatedId]);

  logger.info(`GitHub issue created for issue ${validatedId}: ${githubIssueUrl}`);

  return NextResponse.json({
    success: true,
    data: { githubIssueUrl, alreadyExists: false },
  });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export an exact-signature delegate instead (#658).
const wrappedPost = withErrorHandling(postHandler);
export const POST = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => wrappedPost(request, context);
