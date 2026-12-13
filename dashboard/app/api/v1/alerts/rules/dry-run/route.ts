import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  CONSENSUS_ALERT_TYPES,
  DEFAULT_CHAIN_TIP_STALE_SECONDS,
  defaultConsensusInputs,
  evaluateConsensusRule,
} from '@/lib/consensus-alert-inputs';

export const dynamic = 'force-dynamic';

// Same field names and bounds as POST /api/v1/alerts/rules, minus the fields
// a dry run does not need (name, severity, channels).
const DryRunSchema = z.object({
  conditionType: z.enum(CONSENSUS_ALERT_TYPES),
  thresholdValue: z.number().positive().default(DEFAULT_CHAIN_TIP_STALE_SECONDS),
  durationMinutes: z.number().int().min(1).max(1440).default(5),
});

/**
 * POST /api/v1/alerts/rules/dry-run
 *
 * Evaluates a consensus-event rule (#1140, #1162, #1169) against live data and
 * returns whether it WOULD fire, with the sampled values. Writes nothing: no
 * alert, no condition state, no stored timeout-rate sample, no notification.
 * When an input is unmeasured the response says so and `wouldFire` is null,
 * never false.
 *
 * Requires the same permission as creating a rule ('admin').
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const parsed = DryRunSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') },
      { status: 400 }
    );
  }
  const rule = parsed.data;
  const evaluation = await evaluateConsensusRule(rule, defaultConsensusInputs, { record: false });

  if (!evaluation.measured) {
    return NextResponse.json({
      success: true,
      data: { conditionType: rule.conditionType, measured: false, wouldFire: null, reason: evaluation.reason },
    });
  }

  return NextResponse.json({
    success: true,
    data: {
      conditionType: rule.conditionType,
      measured: true,
      wouldFire: evaluation.value.candidates.length > 0,
      candidates: evaluation.value.candidates,
      sampled: evaluation.value.sampled,
    },
  });
}

export const POST = withErrorHandling(postHandler);
