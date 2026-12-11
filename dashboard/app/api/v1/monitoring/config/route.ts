import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  diffManagedConfig,
  loadManagedRows,
  loadMonitoringConfig,
  syncMonitoringConfig,
  toAlertRule,
} from '@/lib/monitoring-as-code';

/**
 * GET /api/v1/monitoring/config
 *
 * Monitoring-as-code status (issue #682): the config bundles loaded from
 * dashboard/config/monitoring, validation errors, the content-hash version,
 * and drift between the versioned config and the config-managed rows in the
 * database. Requires authentication — config reveals monitored endpoints
 * and alert thresholds (same posture as /api/v1/alerts/rules).
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const loaded = loadMonitoringConfig();
  const managed = await loadManagedRows(query);

  // applied=false → migration 196 not run yet; drift cannot be computed.
  const drift = managed
    ? {
        checks: diffManagedConfig(
          loaded.checks.map((c) => c.slug),
          managed.checks,
          loaded.version
        ),
        alertRules: diffManagedConfig(
          loaded.alertRules.map((r) => r.slug),
          managed.rules,
          loaded.version
        ),
      }
    : null;

  return NextResponse.json({
    success: true,
    data: {
      dir: loaded.dir,
      files: loaded.files,
      bundleVersions: loaded.bundleVersions,
      version: loaded.version,
      valid: loaded.valid,
      errors: loaded.errors,
      counts: {
        checks: loaded.checks.length,
        alertRules: loaded.alertRules.length,
      },
      checks: loaded.checks,
      alertRules: loaded.alertRules.map((r) => ({
        ...r,
        engineRule: toAlertRule(r),
      })),
      applied: managed !== null,
      drift,
    },
  });
}

/**
 * POST /api/v1/monitoring/config
 *
 * Apply the versioned config: upsert every declared check/rule keyed by
 * config_slug and disable config-managed rows whose slug disappeared. A
 * config set with validation errors is never applied. Requires
 * authentication — this mutates alerting state.
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const loaded = loadMonitoringConfig();
  if (!loaded.valid) {
    return NextResponse.json(
      {
        success: false,
        error: 'Monitoring config is invalid — refusing to apply',
        errors: loaded.errors,
      },
      { status: 400 }
    );
  }

  const result = await syncMonitoringConfig(query, loaded);

  return NextResponse.json({
    success: true,
    data: result,
  });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
