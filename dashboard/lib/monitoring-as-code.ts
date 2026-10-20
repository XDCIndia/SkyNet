/**
 * Issue #682 — Monitoring-as-code: checks and alert rules as versioned config.
 *
 * Monitoring checks and alert rules live in versioned JSON config files
 * (dashboard/config/monitoring/*.json, tracked in git) instead of being
 * hand-managed through the UI. Each file is a "bundle":
 *
 *   {
 *     "version": "2026-07-27.1",          // human bump marker, required
 *     "checks":     [ MonitoringCheckConfig ... ],     // optional
 *     "alertRules": [ AlertRuleConfig ... ]            // optional
 *   }
 *
 * This module:
 *
 *   1. loadMonitoringConfig() — reads every *.json bundle in the config dir,
 *      validates it against the zod schemas below, and merges the bundles.
 *      Bad JSON / schema violations / duplicate slugs are collected as
 *      per-file errors — a broken bundle never throws, it makes the whole
 *      config set invalid so POST /api/v1/monitoring/config refuses to
 *      apply it.
 *   2. configVersion() — sha256 content hash over the canonical (key-sorted,
 *      slug-sorted) config set. This is the version stamp written to
 *      config_version on every synced row, so drift between git and the
 *      live DB is one comparison.
 *   3. toAlertRule() — maps a config rule onto the canonical alert engine's
 *      AlertRule shape (lib/alert-engine.ts) with a deterministic
 *      `mac:<slug>` id.
 *   4. diffManagedConfig() — pure create/deactivate/up-to-date plan between
 *      the desired config slugs and the config-managed rows in the DB.
 *   5. syncMonitoringConfig() — applies the config set: upserts checks into
 *      skynet.monitoring_checks and rules into skynet.alert_rules keyed by
 *      config_slug (migration 196), stamps config_version, and DISABLES
 *      config-managed rows whose slug disappeared from the config. Rows
 *      created via UI/API (config_slug NULL) are never touched — disabling
 *      rather than deleting preserves alert history.
 *
 * Surfacing: GET /api/v1/monitoring/config reports the loaded config,
 * validation errors, and DB drift; POST /api/v1/monitoring/config applies
 * the sync.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { z } from 'zod';
import type { AlertRule, AlertSeverity } from './alert-engine';
import {
  COMPOSITE_GROUP_BY_KEYS,
  validateCompositeExpression,
  type CompositeExpression,
} from './alert-expressions';

// ─────────────────────────────────────────────────────────────
// Schemas
// ─────────────────────────────────────────────────────────────

/** Stable kebab-case identifier — the upsert key for every managed row. */
export const CONFIG_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

const slugSchema = z
  .string()
  .regex(CONFIG_SLUG_PATTERN, 'slug must be kebab-case (lowercase, digits, dashes)');

/**
 * Condition types a config rule may use — exactly the set allowed by the
 * skynet.alert_rules condition_type CHECK after migration 159.
 */
export const CONFIG_CONDITION_TYPES = [
  'node_offline',
  'sync_behind',
  'disk_usage',
  'peer_count',
  'cpu_usage',
  'memory_usage',
  'stale_client_version',
  'sync_stall',
  'block_divergence',
  'composite',
  'client_outdated',
] as const;

export type ConfigConditionType = (typeof CONFIG_CONDITION_TYPES)[number];

/** A monitoring check declared in config (desired-state endpoint probe). */
export const monitoringCheckConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  type: z.enum(['http', 'tcp']),
  /** http(s) URL for http checks, host:port for tcp checks. */
  target: z.string().min(1).max(500),
  intervalSeconds: z.number().int().min(10).max(3600).default(60),
  timeoutSeconds: z.number().int().min(1).max(60).default(10),
  /** Expected HTTP status code (http checks only). */
  expectedStatus: z.number().int().min(100).max(599).optional(),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
  enabled: z.boolean().default(true),
});

export type MonitoringCheckConfig = z.infer<typeof monitoringCheckConfigSchema>;

// #640 composite expression: validated by the pure tree validator
// (depth/leaf caps, sample-based leaf types only) — same rule as the
// /api/v1/alerts/rules API schema.
const compositeExpressionSchema = z.custom<unknown>(
  (v) => validateCompositeExpression(v).valid,
  (v) => ({ message: validateCompositeExpression(v).error || 'Invalid composite expression' })
);

/** An alert rule declared in config — mirrors the alert-rules API schema. */
export const alertRuleConfigSchema = z
  .object({
    slug: slugSchema,
    name: z.string().min(1).max(100),
    description: z.string().max(500).optional(),
    conditionType: z.enum(CONFIG_CONDITION_TYPES),
    thresholdValue: z.number().positive(),
    durationMinutes: z.number().int().min(1).max(1440).default(5),
    severity: z.enum(['critical', 'warning', 'info']).default('warning'),
    cooldownMinutes: z.number().int().min(0).max(1440).default(30),
    /** #668 hysteresis dead band (null/omitted = same as thresholdValue). */
    restoreThresholdValue: z.number().min(0).nullable().optional(),
    /** #668 minimum time-in-state before firing. */
    minBreachMinutes: z.number().int().min(0).max(1440).optional(),
    /** #640 composite Boolean monitor (composite rules only). */
    expression: compositeExpressionSchema.optional(),
    /** #640 per-group multi-alerts (composite rules only). */
    groupBy: z.array(z.enum(COMPOSITE_GROUP_BY_KEYS)).max(3).optional(),
    /** #640 breach must hold this long before firing (composite rules). */
    forDurationMinutes: z.number().int().min(0).max(1440).optional(),
    enabled: z.boolean().default(true),
  })
  .superRefine((val, ctx) => {
    if (val.expression !== undefined && val.conditionType !== 'composite') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expression'],
        message: 'expression is only valid when conditionType is composite',
      });
    }
    if (val.conditionType === 'composite' && val.expression === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expression'],
        message: 'composite rules require an expression',
      });
    }
    if (val.groupBy !== undefined && val.groupBy.length > 0 && val.conditionType !== 'composite') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['groupBy'],
        message: 'groupBy is only valid when conditionType is composite',
      });
    }
  });

export type AlertRuleConfig = z.infer<typeof alertRuleConfigSchema>;

/** One config file in the monitoring config dir. */
export const monitoringBundleSchema = z
  .object({
    version: z.string().min(1).max(50),
    description: z.string().max(500).optional(),
    checks: z.array(monitoringCheckConfigSchema).max(500).optional(),
    alertRules: z.array(alertRuleConfigSchema).max(500).optional(),
  })
  .refine((b) => (b.checks?.length ?? 0) + (b.alertRules?.length ?? 0) > 0, {
    message: 'bundle must declare at least one check or alert rule',
  });

export type MonitoringBundle = z.infer<typeof monitoringBundleSchema>;

// ─────────────────────────────────────────────────────────────
// Loaded config set
// ─────────────────────────────────────────────────────────────

export interface ConfigFileError {
  /** File name within the config dir, or null for dir-level errors. */
  file: string | null;
  message: string;
}

export interface LoadedMonitoringConfig {
  /** Directory the bundles were read from. */
  dir: string;
  /** Bundle file names loaded, sorted. */
  files: string[];
  /** Bundle version markers, keyed by file name. */
  bundleVersions: Record<string, string>;
  checks: MonitoringCheckConfig[];
  alertRules: AlertRuleConfig[];
  /** Content hash over the canonical config set (12 hex chars). */
  version: string;
  errors: ConfigFileError[];
  /** True when the whole config set validated cleanly. */
  valid: boolean;
}

// ─────────────────────────────────────────────────────────────
// Version stamp — pure
// ─────────────────────────────────────────────────────────────

/** JSON.stringify with recursively sorted object keys. */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Content hash over the config set, independent of bundle file boundaries,
 * array order, and key order. First 12 hex chars of sha256 — enough to
 * detect drift, short enough to display.
 */
export function configVersion(
  checks: MonitoringCheckConfig[],
  alertRules: AlertRuleConfig[]
): string {
  const bySlug = <T extends { slug: string }>(a: T, b: T) => a.slug.localeCompare(b.slug);
  const canonical = canonicalStringify({
    alertRules: [...alertRules].sort(bySlug),
    checks: [...checks].sort(bySlug),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

/** Slugs appearing more than once across the merged bundles. */
export function findDuplicateSlugs(slugs: string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const slug of slugs) {
    if (seen.has(slug)) dupes.add(slug);
    seen.add(slug);
  }
  return [...dupes].sort();
}

// ─────────────────────────────────────────────────────────────
// Loader (fs)
// ─────────────────────────────────────────────────────────────

/** Default config dir: env override wins, then <cwd>/config/monitoring. */
export function resolveConfigDir(): string {
  if (process.env.MONITORING_CONFIG_DIR) {
    return process.env.MONITORING_CONFIG_DIR;
  }
  return path.join(process.cwd(), 'config', 'monitoring');
}

/**
 * Load and validate every *.json bundle in the config dir. Never throws on
 * bad content — all problems land in `errors` and `valid` flips false.
 */
export function loadMonitoringConfig(configDir?: string): LoadedMonitoringConfig {
  const dir = configDir ?? resolveConfigDir();
  const errors: ConfigFileError[] = [];
  const checks: MonitoringCheckConfig[] = [];
  const alertRules: AlertRuleConfig[] = [];
  const bundleVersions: Record<string, string> = {};

  let files: string[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort();
  } catch {
    errors.push({ file: null, message: `config directory not found or unreadable: ${dir}` });
  }

  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
    } catch (err) {
      errors.push({
        file,
        message: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const parsed = monitoringBundleSchema.safeParse(raw);
    if (!parsed.success) {
      const summary = parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      errors.push({ file, message: `schema validation failed: ${summary}` });
      continue;
    }

    bundleVersions[file] = parsed.data.version;
    checks.push(...(parsed.data.checks ?? []));
    alertRules.push(...(parsed.data.alertRules ?? []));
  }

  // Slugs are the upsert key — duplicates across bundles are ambiguous.
  for (const slug of findDuplicateSlugs(checks.map((c) => c.slug))) {
    errors.push({ file: null, message: `duplicate check slug "${slug}" across bundles` });
  }
  for (const slug of findDuplicateSlugs(alertRules.map((r) => r.slug))) {
    errors.push({ file: null, message: `duplicate alert rule slug "${slug}" across bundles` });
  }

  return {
    dir,
    files,
    bundleVersions,
    checks,
    alertRules,
    version: configVersion(checks, alertRules),
    errors,
    valid: errors.length === 0,
  };
}

// ─────────────────────────────────────────────────────────────
// Mapping to the canonical alert engine — pure
// ─────────────────────────────────────────────────────────────

/** Deterministic engine id for a config-managed rule. */
export function configRuleId(slug: string): string {
  return `mac:${slug}`;
}

/** Map a config rule onto the alert engine's AlertRule shape. */
export function toAlertRule(config: AlertRuleConfig): AlertRule {
  return {
    id: configRuleId(config.slug),
    name: config.name,
    nodeId: null,
    conditionType: config.conditionType as AlertRule['conditionType'],
    thresholdValue: config.thresholdValue,
    durationMinutes: config.durationMinutes,
    severity: config.severity as AlertSeverity,
    cooldownMinutes: config.cooldownMinutes,
    restoreThresholdValue: config.restoreThresholdValue ?? null,
    minBreachMinutes: config.minBreachMinutes ?? 0,
    expression: (config.expression ?? null) as CompositeExpression | null,
    groupBy: config.groupBy ?? [],
    forDurationMinutes: config.forDurationMinutes ?? 0,
  };
}

// ─────────────────────────────────────────────────────────────
// Drift / sync plan — pure
// ─────────────────────────────────────────────────────────────

/** A config-managed row as read back from the DB. */
export interface ManagedRow {
  slug: string;
  configVersion: string | null;
  active: boolean;
}

export interface SyncPlan {
  /** Desired slugs the sync will upsert. */
  toApply: string[];
  /** Managed DB slugs absent from config — the sync disables these. */
  toDeactivate: string[];
  /** Managed DB rows already stamped with the current config version. */
  upToDate: string[];
}

/**
 * Diff the desired config slugs against the config-managed rows in the DB.
 * Rows created via UI/API (no config_slug) are excluded by the caller's
 * query and therefore never appear here.
 */
export function diffManagedConfig(
  desiredSlugs: string[],
  managedRows: ManagedRow[],
  version: string
): SyncPlan {
  const desired = new Set(desiredSlugs);
  return {
    toApply: [...desired].sort(),
    toDeactivate: managedRows.map((r) => r.slug).filter((s) => !desired.has(s)).sort(),
    upToDate: managedRows
      .filter((r) => desired.has(r.slug) && r.configVersion === version)
      .map((r) => r.slug)
      .sort(),
  };
}

// ─────────────────────────────────────────────────────────────
// Sync (DB)
// ─────────────────────────────────────────────────────────────

type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount?: number | null }>;

export interface SyncResult {
  checksUpserted: number;
  checksDisabled: number;
  rulesUpserted: number;
  rulesDisabled: number;
  version: string;
}

/**
 * Apply a validated config set to the database. Upserts every declared
 * check/rule keyed by config_slug, stamps config_version, and disables
 * config-managed rows whose slug is no longer declared. Callers must check
 * loaded.valid first — a partially-valid config set is never applied.
 */
export async function syncMonitoringConfig(
  queryFn: QueryFn,
  loaded: LoadedMonitoringConfig
): Promise<SyncResult> {
  // Checks ──────────────────────────────────────────────────────────────
  for (const check of loaded.checks) {
    await queryFn(
      `INSERT INTO skynet.monitoring_checks
         (config_slug, name, description, check_type, target,
          interval_seconds, timeout_seconds, expected_status,
          severity, enabled, config_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (config_slug) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         check_type = EXCLUDED.check_type,
         target = EXCLUDED.target,
         interval_seconds = EXCLUDED.interval_seconds,
         timeout_seconds = EXCLUDED.timeout_seconds,
         expected_status = EXCLUDED.expected_status,
         severity = EXCLUDED.severity,
         enabled = EXCLUDED.enabled,
         config_version = EXCLUDED.config_version,
         updated_at = NOW()`,
      [
        check.slug,
        check.name,
        check.description ?? null,
        check.type,
        check.target,
        check.intervalSeconds,
        check.timeoutSeconds,
        check.expectedStatus ?? null,
        check.severity,
        check.enabled,
        loaded.version,
      ]
    );
  }

  const checkSlugs = loaded.checks.map((c) => c.slug);
  const disabledChecks = await queryFn(
    `UPDATE skynet.monitoring_checks
     SET enabled = false, updated_at = NOW()
     WHERE NOT (config_slug = ANY($1))
       AND enabled = true
     RETURNING id`,
    [checkSlugs]
  );

  // Alert rules ─────────────────────────────────────────────────────────
  for (const rule of loaded.alertRules) {
    await queryFn(
      `INSERT INTO skynet.alert_rules
         (name, description, node_id, condition_type, threshold_value,
          duration_minutes, severity, is_active, cooldown_minutes,
          restore_threshold_value, min_breach_minutes,
          expression, group_by, for_duration_minutes,
          config_slug, config_version)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (config_slug) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         condition_type = EXCLUDED.condition_type,
         threshold_value = EXCLUDED.threshold_value,
         duration_minutes = EXCLUDED.duration_minutes,
         severity = EXCLUDED.severity,
         is_active = EXCLUDED.is_active,
         cooldown_minutes = EXCLUDED.cooldown_minutes,
         restore_threshold_value = EXCLUDED.restore_threshold_value,
         min_breach_minutes = EXCLUDED.min_breach_minutes,
         expression = EXCLUDED.expression,
         group_by = EXCLUDED.group_by,
         for_duration_minutes = EXCLUDED.for_duration_minutes,
         config_version = EXCLUDED.config_version,
         updated_at = NOW()`,
      [
        rule.name,
        rule.description ?? null,
        rule.conditionType,
        rule.thresholdValue,
        rule.durationMinutes,
        rule.severity,
        rule.enabled,
        rule.cooldownMinutes,
        rule.restoreThresholdValue ?? null,
        rule.minBreachMinutes ?? 0,
        rule.expression !== undefined ? JSON.stringify(rule.expression) : null,
        rule.groupBy ?? [],
        rule.forDurationMinutes ?? 0,
        rule.slug,
        loaded.version,
      ]
    );
  }

  const ruleSlugs = loaded.alertRules.map((r) => r.slug);
  const disabledRules = await queryFn(
    `UPDATE skynet.alert_rules
     SET is_active = false, updated_at = NOW()
     WHERE config_slug IS NOT NULL
       AND NOT (config_slug = ANY($1))
       AND is_active = true
     RETURNING id`,
    [ruleSlugs]
  );

  return {
    checksUpserted: loaded.checks.length,
    checksDisabled: disabledChecks.rows.length,
    rulesUpserted: loaded.alertRules.length,
    rulesDisabled: disabledRules.rows.length,
    version: loaded.version,
  };
}

/**
 * Read back the config-managed rows for drift reporting. Returns null when
 * migration 196 has not been applied yet (missing table/columns).
 */
export async function loadManagedRows(
  queryFn: QueryFn
): Promise<{ checks: ManagedRow[]; rules: ManagedRow[] } | null> {
  try {
    const [checks, rules] = await Promise.all([
      queryFn(
        `SELECT config_slug AS slug, config_version, enabled AS active
         FROM skynet.monitoring_checks ORDER BY config_slug`
      ),
      queryFn(
        `SELECT config_slug AS slug, config_version, is_active AS active
         FROM skynet.alert_rules WHERE config_slug IS NOT NULL ORDER BY config_slug`
      ),
    ]);
    const map = (rows: any[]): ManagedRow[] =>
      rows.map((r) => ({
        slug: String(r.slug),
        configVersion: r.config_version != null ? String(r.config_version) : null,
        active: Boolean(r.active),
      }));
    return { checks: map(checks.rows), rules: map(rules.rows) };
  } catch (err: any) {
    if (
      err?.message?.includes('monitoring_checks') ||
      err?.message?.includes('config_slug') ||
      err?.message?.includes('does not exist')
    ) {
      return null;
    }
    throw err;
  }
}
