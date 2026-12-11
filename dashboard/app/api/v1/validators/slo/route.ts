import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { normalizeAddress } from '@/lib/sealing-accountability';
import {
  EPOCHS_PER_DAY,
  FAST_BURN_WINDOW_EPOCHS,
  SEVERITY_RANK,
  SLOW_BURN_WINDOW_EPOCHS,
  SLO_ALERT_RULE_TYPE,
  computeValidatorSlo,
  getDefaultSloConfig,
  parseSloOverrides,
  sloAlertFingerprint,
  worstSeverity,
  type SealingAggregate,
  type SloConfig,
  type SloOverrides,
  type ValidatorSloStatus,
} from '@/lib/slo-budgets';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/validators/slo?masternode=0x...&target=99.5&days=30
 *
 * SLO error budgets and burn-rate alerting for validator uptime (Issue #639).
 *
 * Reads per-epoch sealing accountability (skynet.sealing_stats, migration
 * 106) and evaluates each validator against its SLO:
 *
 * - Error budget over a rolling compliance window (default 30 days): how
 *   many missed slots the target permits and how much is left.
 * - Burn rate over a fast (~6h) and a slow (~3d) window, classified with
 *   the SRE multi-window pattern (both windows must confirm the severity).
 * - While a validator is warning/critical the route keeps a deduped row in
 *   skynet.alerts (fingerprint validator-slo-burn-<address>); the alert is
 *   resolved when the burn rate returns to ok.
 *
 * Targets come from skynet.validator_slo_configs (migration 206, scope
 * 'network' or a validator address), falling back to the VALIDATOR_SLO_*
 * env defaults. ?target= / ?days= override per request. Degrades
 * gracefully: missing tables -> storageReady=false / env config; epochs are
 * the window unit (48 epochs/day at 900-block, ~2s epochs).
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const masternodeParam = searchParams.get('masternode');

    // Optional per-validator filter (validated; query strings are hostile)
    let masternodeFilter: string | null = null;
    if (masternodeParam) {
      masternodeFilter = normalizeAddress(masternodeParam);
      if (!masternodeFilter) {
        return NextResponse.json(
          { success: false, error: 'Invalid masternode address' },
          { status: 400 },
        );
      }
    }

    const parsed = parseSloOverrides(searchParams.get('target'), searchParams.get('days'));
    if (parsed.error !== null) {
      return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });
    }
    const overrides: SloOverrides = parsed.overrides;

    const scope = masternodeFilter ?? 'network';
    const { config: baseConfig, source: configSource } = await loadSloConfig(scope);
    const config: SloConfig = {
      ...baseConfig,
      targetPct: overrides.targetPct ?? baseConfig.targetPct,
      windowDays: overrides.windowDays ?? baseConfig.windowDays,
    };

    const windowEpochs = Math.max(
      Math.ceil(config.windowDays * EPOCHS_PER_DAY),
      SLOW_BURN_WINDOW_EPOCHS,
    );

    let windowRows: SealingAggregate[];
    let fastRows: SealingAggregate[];
    let slowRows: SealingAggregate[];
    try {
      windowRows = await aggregateSealing(windowEpochs, masternodeFilter);
      fastRows = await aggregateSealing(FAST_BURN_WINDOW_EPOCHS, masternodeFilter);
      slowRows = await aggregateSealing(SLOW_BURN_WINDOW_EPOCHS, masternodeFilter);
    } catch (error: any) {
      // sealing_stats table may not exist yet (migration 106 not applied)
      return NextResponse.json(
        {
          success: true,
          data: {
            status: 'no_data',
            storageReady: false,
            error: `Sealing stats unavailable: ${error?.message ?? 'unknown'}`,
            config: { ...config, source: configSource },
            validators: [],
            summary: null,
          },
          timestamp: new Date().toISOString(),
        },
        { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
      );
    }

    const fastByValidator = new Map(fastRows.map((r) => [r.masternode, r]));
    const slowByValidator = new Map(slowRows.map((r) => [r.masternode, r]));

    const validators: ValidatorSloStatus[] = windowRows.map((row) =>
      computeValidatorSlo(
        row,
        fastByValidator.get(row.masternode) ?? null,
        slowByValidator.get(row.masternode) ?? null,
        config,
      ),
    );

    // Worst first: severity rank, then least budget remaining.
    validators.sort((a, b) => {
      const sevDiff =
        SEVERITY_RANK[b.burnRate.severity] - SEVERITY_RANK[a.burnRate.severity];
      if (sevDiff !== 0) return sevDiff;
      return (a.budget.remainingPct ?? Infinity) - (b.budget.remainingPct ?? Infinity);
    });

    // Alert side-effects must never break the read path.
    for (const status of validators) {
      try {
        await syncBurnAlert(status, config);
      } catch {
        // skynet.alerts may be unavailable — skip silently
      }
    }

    const alerting = validators.filter((v) => v.burnRate.severity !== 'ok');

    return NextResponse.json(
      {
        success: true,
        data: {
          status: validators.length > 0 ? 'ok' : 'no_data',
          storageReady: true,
          config: { ...config, source: configSource },
          windows: {
            complianceEpochs: windowEpochs,
            fastEpochs: FAST_BURN_WINDOW_EPOCHS,
            slowEpochs: SLOW_BURN_WINDOW_EPOCHS,
          },
          validators,
          summary: {
            validatorCount: validators.length,
            exhaustedBudgets: validators.filter((v) => v.budget.exhausted).length,
            alertingValidators: alerting.length,
            worstSeverity: worstSeverity(validators),
          },
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } },
    );
  } catch (error: any) {
    console.error('Validator SLO error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 },
    );
  }
}

/**
 * Resolve the SLO config for a scope from skynet.validator_slo_configs;
 * the validator-specific row wins over the 'network' row. Falls back to the
 * env defaults when the table is missing or has no matching row.
 */
async function loadSloConfig(
  scope: string,
): Promise<{ config: SloConfig; source: 'db' | 'env' }> {
  const fallback = getDefaultSloConfig();
  try {
    const rows = await queryAll(
      `SELECT scope, target_pct, window_days, fast_burn_threshold, slow_burn_threshold
       FROM skynet.validator_slo_configs
       WHERE scope IN ($1, 'network')`,
      [scope],
    );
    const row =
      rows.find((r: any) => r.scope === scope) ?? rows.find((r: any) => r.scope === 'network');
    if (!row) return { config: fallback, source: 'env' };
    return {
      config: {
        targetPct: Number(row.target_pct),
        windowDays: Number(row.window_days),
        fastBurnThreshold: Number(row.fast_burn_threshold),
        slowBurnThreshold: Number(row.slow_burn_threshold),
      },
      source: 'db',
    };
  } catch {
    // validator_slo_configs table may not exist yet (migration 206 not applied)
    return { config: fallback, source: 'env' };
  }
}

/** Per-validator sealing totals over the last `epochs` epochs. */
async function aggregateSealing(
  epochs: number,
  masternode: string | null,
): Promise<SealingAggregate[]> {
  const rows = await queryAll(
    `SELECT masternode,
            SUM(assigned_slots)::int AS assigned_slots,
            SUM(sealed_slots)::int   AS sealed_slots,
            SUM(missed_slots)::int   AS missed_slots
     FROM skynet.sealing_stats
     WHERE epoch >= (SELECT COALESCE(MAX(epoch), 0) FROM skynet.sealing_stats) - $1
       ${masternode ? 'AND masternode = $2' : ''}
     GROUP BY masternode`,
    masternode ? [epochs, masternode] : [epochs],
  );
  return rows.map((r: any) => ({
    masternode: r.masternode,
    assignedSlots: Number(r.assigned_slots) || 0,
    sealedSlots: Number(r.sealed_slots) || 0,
    missedSlots: Number(r.missed_slots) || 0,
  }));
}

/**
 * Keep one deduped skynet.alerts row per validator in sync with the current
 * burn-rate severity: upsert while warning/critical, resolve when ok.
 */
async function syncBurnAlert(status: ValidatorSloStatus, config: SloConfig): Promise<void> {
  const fingerprint = sloAlertFingerprint(status.masternode);
  const severity = status.burnRate.severity;

  if (severity === 'ok') {
    await query(
      `UPDATE skynet.alerts
          SET status = 'resolved', resolved_at = NOW()
        WHERE fingerprint = $1 AND status = 'active'`,
      [fingerprint],
    );
    return;
  }

  const title = `Validator SLO burn rate ${severity}: ${status.xdcAddress}`;
  const message =
    `Burn rate fast=${status.burnRate.fast ?? 'n/a'} slow=${status.burnRate.slow ?? 'n/a'} ` +
    `against SLO ${config.targetPct}% over ${config.windowDays}d. ` +
    `Error budget remaining: ${status.budget.remainingPct ?? 'n/a'}% ` +
    `(${status.budget.remainingSlots}/${status.budget.budgetSlots} slots).`;

  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, rule_type, triggered_at)
     VALUES ($1, $2, $3, 'active', $4, $5, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET
       severity     = EXCLUDED.severity,
       title        = EXCLUDED.title,
       message      = EXCLUDED.message,
       status       = 'active',
       resolved_at  = NULL,
       triggered_at = NOW()`,
    [severity, title, message, fingerprint, SLO_ALERT_RULE_TYPE],
  );
}
