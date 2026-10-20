/**
 * Grafana dashboard-as-code tests (#501).
 *
 * 1. The generator produces structurally valid dashboard JSON (panels, rows,
 *    targets, datasource templating).
 * 2. The committed grafana/dashboards/skynet-overview.json matches the
 *    generator output (no hand-edits / drift).
 * 3. Every PromQL expression references metric names that actually exist in
 *    the prom-client registry (lib/metrics.ts) — a panel pointing at a
 *    non-existent series fails here, not in Grafana.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDashboard,
  buildConsensusDashboard,
  buildOperatorDashboard,
  buildRewardsDashboard,
} from '../../../grafana/scripts/gen-grafana-dashboard.mjs';
import { metricsRegistry } from '@/lib/metrics';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMITTED_JSON = resolve(HERE, '../../../grafana/dashboards/skynet-overview.json');

interface Panel {
  id: number;
  type: string;
  title: string;
  targets?: { expr: string }[];
  panels?: Panel[];
}

/** Extract skynet_* metric tokens from a PromQL expression. */
function metricTokens(expr: string): string[] {
  const matches = expr.match(/skynet_[a-z0-9_]+/g) ?? [];
  return [...new Set(matches)];
}

/**
 * Map an exposed-series token to its registered metric name: histograms and
 * summaries expose _bucket/_sum/_count/_created suffixed series; the registry
 * knows only the base name.
 */
function baseMetricName(token: string): string {
  return token.replace(/(_bucket|_sum|_count|_created)$/, '');
}

function allTargets(panels: Panel[]): { title: string; expr: string }[] {
  const out: { title: string; expr: string }[] = [];
  for (const p of panels) {
    for (const t of p.targets ?? []) out.push({ title: p.title, expr: t.expr });
    if (p.panels) out.push(...allTargets(p.panels));
  }
  return out;
}

describe('grafana dashboard-as-code (#501)', () => {
  const dashboard = buildDashboard() as {
    uid: string;
    title: string;
    schemaVersion: number;
    panels: Panel[];
  };

  it('has the expected structure', () => {
    expect(dashboard.uid).toBe('skynet-overview');
    expect(dashboard.title).toContain('SkyNet');
    expect(dashboard.schemaVersion).toBeGreaterThan(0);
    expect(Array.isArray(dashboard.panels)).toBe(true);

    const rows = dashboard.panels.filter((p) => p.type === 'row');
    const withTargets = dashboard.panels.filter(
      (p) => (p.targets?.length ?? 0) > 0
    );
    // 8 sections: fleet health, ethstats ingest, ws, db pool, alert engine,
    // stats latency, rpc probes, stall predictions.
    expect(rows.length).toBe(8);
    expect(withTargets.length).toBeGreaterThanOrEqual(16);

    // Panel ids are unique.
    const ids = dashboard.panels.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);

    // Every target carries a PromQL expression.
    for (const { title, expr } of allTargets(dashboard.panels)) {
      expect(expr, `panel "${title}" target`).toMatch(/skynet_/);
    }
  });

  it('committed JSON is valid and matches the generator output', () => {
    const committed = readFileSync(COMMITTED_JSON, 'utf8');
    const parsed = JSON.parse(committed); // throws on invalid JSON
    expect(parsed.uid).toBe('skynet-overview');
    expect(committed).toBe(JSON.stringify(buildDashboard(), null, 2) + '\n');
  });

  it('only references metric names exposed by the prom-client registry', () => {
    const registered = new Set(
      metricsRegistry.getMetricsAsArray().map((m) => m.name)
    );
    // Sanity: the registry actually contains the core series, so a broken
    // import can't make this test vacuously pass.
    expect(registered.has('skynet_http_requests_total')).toBe(true);
    expect(registered.has('skynet_ethstats_events_total')).toBe(true);
    expect(registered.has('skynet_ws_connections')).toBe(true);
    expect(registered.has('skynet_ws_broadcasts_total')).toBe(true);
    expect(registered.has('skynet_db_pool_clients')).toBe(true);
    expect(registered.has('skynet_alerts_fired_total')).toBe(true);
    expect(registered.has('skynet_alert_engine_runs_total')).toBe(true);
    expect(registered.has('skynet_rpc_probes_total')).toBe(true);
    expect(registered.has('skynet_rpc_probe_duration_ms')).toBe(true);
    expect(registered.has('skynet_stall_predictions_total')).toBe(true);

    const unknown: string[] = [];
    for (const { title, expr } of allTargets(dashboard.panels)) {
      for (const token of metricTokens(expr)) {
        if (!registered.has(baseMetricName(token))) {
          unknown.push(`panel "${title}": ${token}`);
        }
      }
    }
    expect(unknown).toEqual([]);
  });
});

describe('per-masternode dashboards (#1164)', () => {
  const cases = [
    ['skynet-consensus.json', buildConsensusDashboard],
    ['skynet-operator.json', buildOperatorDashboard],
    ['skynet-rewards.json', buildRewardsDashboard],
  ] as const;
  const registered = new Set(metricsRegistry.getMetricsAsArray().map((m) => m.name));

  for (const [file, build] of cases) {
    it(`${file}: committed JSON matches generator and only uses registered series`, () => {
      const committed = readFileSync(resolve(HERE, '../../../grafana/dashboards', file), 'utf8');
      expect(committed).toBe(JSON.stringify(build(), null, 2) + '\n');
      const dash = build() as { panels: Panel[] };
      const unknown: string[] = [];
      for (const { title, expr } of allTargets(dash.panels)) {
        for (const token of expr.match(/(?:skynet|xdc)_[a-z0-9_]+/g) ?? []) {
          if (!registered.has(baseMetricName(token))) unknown.push(`panel "${title}": ${token}`);
        }
      }
      expect(unknown).toEqual([]);
    });
  }

  it('provisioning points at the mounted dashboards directory', () => {
    const yml = readFileSync(resolve(HERE, '../../../grafana/provisioning/dashboards/skynet.yml'), 'utf8');
    expect(yml).toContain('/var/lib/grafana/dashboards');
  });
});
