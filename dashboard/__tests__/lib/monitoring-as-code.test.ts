/**
 * Issue #682 — unit tests for monitoring-as-code: bundle schema validation,
 * content-hash versioning, duplicate-slug detection, the fs loader, engine
 * rule mapping, drift planning, and syncMonitoringConfig against a scripted
 * queryFn.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  alertRuleConfigSchema,
  configRuleId,
  configVersion,
  diffManagedConfig,
  findDuplicateSlugs,
  loadMonitoringConfig,
  monitoringBundleSchema,
  monitoringCheckConfigSchema,
  syncMonitoringConfig,
  toAlertRule,
  type AlertRuleConfig,
  type LoadedMonitoringConfig,
  type MonitoringCheckConfig,
} from '@/lib/monitoring-as-code';

function makeCheck(overrides: Partial<MonitoringCheckConfig> = {}): MonitoringCheckConfig {
  return {
    slug: 'rpc-https',
    name: 'RPC HTTPS',
    type: 'http',
    target: 'https://rpc.example.com',
    intervalSeconds: 60,
    timeoutSeconds: 10,
    severity: 'warning',
    enabled: true,
    ...overrides,
  };
}

function makeRule(overrides: Partial<AlertRuleConfig> = {}): AlertRuleConfig {
  return {
    slug: 'node-offline',
    name: 'Node offline',
    conditionType: 'node_offline',
    thresholdValue: 5,
    durationMinutes: 5,
    severity: 'critical',
    cooldownMinutes: 30,
    enabled: true,
    ...overrides,
  };
}

/** Write bundle JSON files into a fresh tmp dir and return its path. */
function tmpConfigDir(files: Record<string, unknown | string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-test-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(dir, name),
      typeof content === 'string' ? content : JSON.stringify(content)
    );
  }
  return dir;
}

describe('monitoringCheckConfigSchema', () => {
  it('applies defaults and accepts a minimal http check', () => {
    const parsed = monitoringCheckConfigSchema.parse({
      slug: 'rpc-https',
      name: 'RPC HTTPS',
      type: 'http',
      target: 'https://rpc.example.com',
    });
    expect(parsed.intervalSeconds).toBe(60);
    expect(parsed.timeoutSeconds).toBe(10);
    expect(parsed.severity).toBe('warning');
    expect(parsed.enabled).toBe(true);
  });

  it('rejects a bad slug, an unknown type, and an out-of-range status', () => {
    expect(
      monitoringCheckConfigSchema.safeParse({ ...makeCheck(), slug: 'Not Kebab' }).success
    ).toBe(false);
    expect(
      monitoringCheckConfigSchema.safeParse({ ...makeCheck(), type: 'ping' }).success
    ).toBe(false);
    expect(
      monitoringCheckConfigSchema.safeParse({ ...makeCheck(), expectedStatus: 99 }).success
    ).toBe(false);
  });
});

describe('alertRuleConfigSchema', () => {
  it('applies defaults and accepts a minimal rule', () => {
    const parsed = alertRuleConfigSchema.parse({
      slug: 'node-offline',
      name: 'Node offline',
      conditionType: 'node_offline',
      thresholdValue: 5,
    });
    expect(parsed.durationMinutes).toBe(5);
    expect(parsed.severity).toBe('warning');
    expect(parsed.cooldownMinutes).toBe(30);
    expect(parsed.enabled).toBe(true);
  });

  it('rejects condition types outside the alert_rules CHECK constraint', () => {
    expect(
      alertRuleConfigSchema.safeParse({ ...makeRule(), conditionType: 'contract_event' }).success
    ).toBe(false);
  });

  it('enforces the composite cross-field rules', () => {
    // expression on a non-composite rule → invalid
    expect(
      alertRuleConfigSchema.safeParse({
        ...makeRule(),
        expression: { type: 'cpu_usage', threshold: 90 },
      }).success
    ).toBe(false);
    // composite without expression → invalid
    expect(
      alertRuleConfigSchema.safeParse({ ...makeRule(), conditionType: 'composite' }).success
    ).toBe(false);
    // composite with expression → valid
    expect(
      alertRuleConfigSchema.safeParse({
        ...makeRule(),
        conditionType: 'composite',
        expression: {
          op: 'and',
          conditions: [
            { type: 'cpu_usage', threshold: 90 },
            { type: 'memory_usage', threshold: 90 },
          ],
        },
        groupBy: ['tag'],
        thresholdValue: 2,
      }).success
    ).toBe(true);
  });
});

describe('monitoringBundleSchema', () => {
  it('requires a version and at least one entry', () => {
    expect(monitoringBundleSchema.safeParse({ version: '1' }).success).toBe(false);
    expect(
      monitoringBundleSchema.safeParse({ version: '1', checks: [makeCheck()] }).success
    ).toBe(true);
  });
});

describe('configVersion', () => {
  it('is stable regardless of array and key order', () => {
    const a = configVersion([makeCheck()], [makeRule()]);
    const b = configVersion(
      [{ ...makeCheck(), name: 'RPC HTTPS' }],
      [makeRule()]
    );
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
  });

  it('changes when any field changes', () => {
    const a = configVersion([makeCheck()], []);
    const b = configVersion([makeCheck({ intervalSeconds: 120 })], []);
    expect(a).not.toBe(b);
  });
});

describe('findDuplicateSlugs', () => {
  it('reports each duplicated slug once, sorted', () => {
    expect(findDuplicateSlugs(['b', 'a', 'b', 'c', 'a', 'a'])).toEqual(['a', 'b']);
    expect(findDuplicateSlugs(['a', 'b'])).toEqual([]);
  });
});

describe('loadMonitoringConfig', () => {
  it('loads and merges bundles from a directory', () => {
    const dir = tmpConfigDir({
      'checks.json': { version: '1.0', checks: [makeCheck()] },
      'rules.json': { version: '1.0', alertRules: [makeRule()] },
    });
    const loaded = loadMonitoringConfig(dir);
    expect(loaded.valid).toBe(true);
    expect(loaded.files).toEqual(['checks.json', 'rules.json']);
    expect(loaded.bundleVersions).toEqual({ 'checks.json': '1.0', 'rules.json': '1.0' });
    expect(loaded.checks).toHaveLength(1);
    expect(loaded.alertRules).toHaveLength(1);
    expect(loaded.version).toMatch(/^[0-9a-f]{12}$/);
  });

  it('reports invalid JSON and schema violations without throwing', () => {
    const dir = tmpConfigDir({
      'broken.json': '{ not json',
      'bad-schema.json': { checks: [{ slug: 'x' }] },
      'good.json': { version: '1', checks: [makeCheck()] },
    });
    const loaded = loadMonitoringConfig(dir);
    expect(loaded.valid).toBe(false);
    expect(loaded.errors).toHaveLength(2);
    expect(loaded.errors.map((e) => e.file).sort()).toEqual(['bad-schema.json', 'broken.json']);
    // the good bundle still contributes
    expect(loaded.checks).toHaveLength(1);
  });

  it('flags duplicate slugs across bundles', () => {
    const dir = tmpConfigDir({
      'a.json': { version: '1', alertRules: [makeRule()] },
      'b.json': { version: '1', alertRules: [makeRule({ name: 'Duplicate' })] },
    });
    const loaded = loadMonitoringConfig(dir);
    expect(loaded.valid).toBe(false);
    expect(loaded.errors[0]!.message).toContain('duplicate alert rule slug "node-offline"');
  });

  it('reports a missing config directory', () => {
    const loaded = loadMonitoringConfig('/nonexistent/mac-dir');
    expect(loaded.valid).toBe(false);
    expect(loaded.errors[0]!.message).toContain('config directory not found');
  });

  it('loads the repo config dir cleanly', () => {
    const dir = path.resolve(__dirname, '../../config/monitoring');
    const loaded = loadMonitoringConfig(dir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.valid).toBe(true);
    expect(loaded.checks.length).toBeGreaterThan(0);
    expect(loaded.alertRules.length).toBeGreaterThan(0);
  });
});

describe('toAlertRule', () => {
  it('maps config onto the engine AlertRule shape with a deterministic id', () => {
    const rule = toAlertRule(
      makeRule({
        slug: 'disk-usage-high',
        name: 'Disk usage high',
        conditionType: 'disk_usage',
        thresholdValue: 85,
        restoreThresholdValue: 80,
        minBreachMinutes: 10,
      })
    );
    expect(rule.id).toBe('mac:disk-usage-high');
    expect(rule.conditionType).toBe('disk_usage');
    expect(rule.restoreThresholdValue).toBe(80);
    expect(rule.minBreachMinutes).toBe(10);
    expect(rule.expression).toBeNull();
    expect(rule.groupBy).toEqual([]);
    expect(configRuleId('disk-usage-high')).toBe('mac:disk-usage-high');
  });
});

describe('diffManagedConfig', () => {
  it('plans applies, deactivations, and up-to-date rows', () => {
    const plan = diffManagedConfig(
      ['a', 'b'],
      [
        { slug: 'a', configVersion: 'v1', active: true },
        { slug: 'b', configVersion: 'old', active: true },
        { slug: 'gone', configVersion: 'v1', active: true },
      ],
      'v1'
    );
    expect(plan.toApply).toEqual(['a', 'b']);
    expect(plan.toDeactivate).toEqual(['gone']);
    expect(plan.upToDate).toEqual(['a']);
  });
});

describe('syncMonitoringConfig', () => {
  function loadedConfig(overrides: Partial<LoadedMonitoringConfig> = {}): LoadedMonitoringConfig {
    return {
      dir: '/tmp/x',
      files: ['bundle.json'],
      bundleVersions: { 'bundle.json': '1' },
      checks: [makeCheck()],
      alertRules: [makeRule()],
      version: 'abc123def456',
      errors: [],
      valid: true,
      ...overrides,
    };
  }

  it('upserts declared rows, stamps the version, and disables stale rows', async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    const queryFn = async (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      // The two deactivation UPDATEs return RETURNING rows.
      if (text.includes('UPDATE skynet.monitoring_checks')) return { rows: [{ id: 9 }] };
      if (text.includes('UPDATE skynet.alert_rules')) return { rows: [{ id: 7 }, { id: 8 }] };
      return { rows: [] };
    };

    const result = await syncMonitoringConfig(queryFn, loadedConfig());

    expect(result).toEqual({
      checksUpserted: 1,
      checksDisabled: 1,
      rulesUpserted: 1,
      rulesDisabled: 2,
      version: 'abc123def456',
    });

    const checkUpsert = calls.find((c) => c.text.includes('INSERT INTO skynet.monitoring_checks'))!;
    expect(checkUpsert.text).toContain('ON CONFLICT (config_slug)');
    expect(checkUpsert.params).toContain('rpc-https');
    expect(checkUpsert.params).toContain('abc123def456');

    const ruleUpsert = calls.find((c) => c.text.includes('INSERT INTO skynet.alert_rules'))!;
    expect(ruleUpsert.text).toContain('ON CONFLICT (config_slug)');
    expect(ruleUpsert.params).toContain('node-offline');
    expect(ruleUpsert.params).toContain('abc123def456');

    const ruleDisable = calls.find((c) => c.text.includes('UPDATE skynet.alert_rules'))!;
    expect(ruleDisable.text).toContain('config_slug IS NOT NULL');
    expect(ruleDisable.text).toContain('is_active = false');
    expect(ruleDisable.params).toEqual([['node-offline']]);
  });

  it('disables every managed row when the config declares nothing', async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    const queryFn = async (text: string, params?: unknown[]) => {
      calls.push({ text, params });
      return { rows: [] };
    };

    const result = await syncMonitoringConfig(
      queryFn,
      loadedConfig({ checks: [], alertRules: [] })
    );
    expect(result.checksUpserted).toBe(0);
    expect(result.rulesUpserted).toBe(0);
    const disable = calls.find((c) => c.text.includes('UPDATE skynet.alert_rules'))!;
    expect(disable.params).toEqual([[]]);
  });
});
