/**
 * GET/POST /api/v1/security/scorecard
 *
 * Operator security self-assessment scorecard, CCSS-style (Issue #684).
 *
 * GET is public (same precedent as /api/v1/security/posture) and returns the
 * fixed control catalog — aspects, controls, per-level requirements and
 * weights — so UIs and scripts can render the questionnaire. Pass
 * ?history=N (1-50) to include the N most recent submitted assessments
 * (score + certified level only, not the raw answers). When migration 191
 * is not applied the catalog still resolves and history is simply omitted.
 *
 * POST submits an assessment ({ operator?, nodeId?, answers, notes? }),
 * scores it against the catalog server-side (lib/operator-scorecard) and
 * snapshots the result to skynet.operator_security_assessments. Auth is
 * required because submissions write to the database; when the migration
 * is missing the computed scorecard is still returned with persisted:false
 * so an operator never loses their result.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query } from '@/lib/db';
import { withErrorHandling, validateBody, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  computeScorecard,
  getScorecardCatalog,
  validateAnswers,
  certifiedLevelLabel,
} from '@/lib/operator-scorecard';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_HISTORY = 50;

const SubmitAssessmentSchema = z.object({
  operator: z.string().trim().min(1).max(120).optional(),
  nodeId: z.string().trim().min(1).max(120).nullish(),
  answers: z.record(z.string(), z.number()),
  notes: z.string().trim().max(2000).nullish(),
});

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';
}

async function getHandler(request: NextRequest) {
  // Public read — dashboard reads allowed, matching other v1 GETs.
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
  }

  const { searchParams } = new URL(request.url);
  const historyParam = searchParams.get('history');
  const historyLimit = historyParam === null ? 0 : parseInt(historyParam, 10);
  if (historyParam !== null && (!Number.isFinite(historyLimit) || historyLimit < 1 || historyLimit > MAX_HISTORY)) {
    return NextResponse.json(
      { success: false, error: `Invalid history filter (expected 1-${MAX_HISTORY})` },
      { status: 400 },
    );
  }

  // Optional submission history, newest first (migration 191).
  let history:
    | Array<{
        id: number;
        operator: string;
        nodeId: string | null;
        score: number;
        certifiedLevel: number;
        certifiedLevelLabel: string;
        submittedAt: string;
      }>
    | undefined;
  if (historyLimit > 0) {
    history = [];
    try {
      const result = await query<{
        id: string;
        operator: string;
        node_id: string | null;
        score: number;
        certified_level: number;
        submitted_at: string;
      }>(
        `SELECT id, operator, node_id, score, certified_level, submitted_at
         FROM skynet.operator_security_assessments
         ORDER BY submitted_at DESC
         LIMIT $1`,
        [historyLimit],
      );
      history = result.rows.map((row) => ({
        id: Number(row.id),
        operator: row.operator,
        nodeId: row.node_id,
        score: Number(row.score),
        certifiedLevel: Number(row.certified_level),
        certifiedLevelLabel: certifiedLevelLabel(Number(row.certified_level)),
        submittedAt: row.submitted_at,
      }));
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
    }
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        catalog: getScorecardCatalog(),
        ...(history !== undefined ? { history } : {}),
      },
      timestamp: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await validateBody(request, SubmitAssessmentSchema);

  const invalidReason = validateAnswers(body.answers);
  if (invalidReason) {
    throw new ValidationError(`Invalid assessment answers: ${invalidReason}`);
  }

  const operator = body.operator ?? 'anonymous';
  const result = computeScorecard(body.answers);
  const submittedAt = new Date().toISOString();

  // Snapshot the submission (migration 191). A missing table degrades to
  // persisted:false — the operator still gets their computed scorecard.
  let id: number | null = null;
  let persisted = true;
  try {
    const insert = await query<{ id: string }>(
      `INSERT INTO skynet.operator_security_assessments
         (operator, node_id, answers, score, certified_level, aspect_scores, gaps, notes, submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       RETURNING id`,
      [
        operator,
        body.nodeId ?? null,
        JSON.stringify(body.answers),
        result.score,
        result.certifiedLevel,
        JSON.stringify(result.aspectScores),
        JSON.stringify(result.gaps),
        body.notes ?? null,
      ],
    );
    id = Number(insert.rows[0]?.id ?? 0) || null;
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    persisted = false;
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        id,
        operator,
        nodeId: body.nodeId ?? null,
        ...result,
        persisted,
        submittedAt,
      },
      timestamp: submittedAt,
    },
    { status: 201 },
  );
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
