#!/usr/bin/env node
/**
 * gen-grafana-dashboard.mjs — dashboard-as-code generator for SkyNet (#501).
 *
 * Builds grafana/dashboards/skynet-overview.json from panel definitions so
 * the Grafana dashboard is reviewable, diff-able and regenerable instead of
 * a hand-edited JSON blob.
 *
 * Usage:
 *   node grafana/scripts/gen-grafana-dashboard.mjs [--check] [--out <path>]
 *
 *   (default)   writes grafana/dashboards/skynet-overview.json
 *   --check     exits non-zero if the committed file is stale (CI drift guard)
 *   --out PATH  write to PATH instead (used by tests)
 *
 * The dashboard targets a Prometheus datasource (templated as the
 * ${DS_PROMETHEUS} datasource variable, chosen at import time) that scrapes:
 *   - the Next.js dashboard  → GET /api/v1/metrics   (Bearer API key, #483)
 *   - ws-server.ts           → GET :9106/metrics     (METRICS_BEARER_TOKEN)
 *   - ethstats-server.ts     → GET :9107/metrics     (METRICS_BEARER_TOKEN)
 * See docs/GRAFANA.md for the full setup.
 */

import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(HERE, '../dashboards/skynet-overview.json');

const DS = { type: 'prometheus', uid: '${DS_PROMETHEUS}' };

// ── Panel builders ────────────────────────────────────────────────────────────

let nextId = 1;

function basePanel(type, title, gridPos, extra = {}) {
  return {
    id: nextId++,
    type,
    title,
    datasource: DS,
    gridPos, // { h, w, x, y }
    fieldConfig: { defaults: {}, overrides: [] },
    options: {},
    ...extra,
  };
}

function timeseries(title, gridPos, targets, extra = {}) {
  return basePanel('timeseries', title, gridPos, {
    targets,
    options: {
      legend: { displayMode: 'list', placement: 'bottom', showLegend: true },
      tooltip: { mode: 'multi', sort: 'desc' },
    },
    ...extra,
  });
}

function stat(title, gridPos, targets, extra = {}) {
  return basePanel('stat', title, gridPos, {
    targets,
    options: {
      colorMode: 'value',
      graphMode: 'area',
      justifyMode: 'auto',
      orientation: 'auto',
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
    },
    ...extra,
  });
}

function gauge(title, gridPos, targets, extra = {}) {
  return basePanel('gauge', title, gridPos, {
    targets,
    options: {
      orientation: 'auto',
      reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
      showThresholdLabels: false,
      showThresholdMarkers: true,
    },
    ...extra,
  });
}

function row(title, y) {
  return {
    id: nextId++,
    type: 'row',
    title,
    gridPos: { h: 1, w: 24, x: 0, y },
    collapsed: false,
    panels: [],
  };
}

function target(expr, legend, extra = {}) {
  return {
    refId: String.fromCharCode(65 + target._n++),
    expr,
    legendFormat: legend,
    range: true,
    datasource: DS,
    ...extra,
  };
}
function resetRefIds() {
  target._n = 0;
}

// ── Dashboard definition ──────────────────────────────────────────────────────
// Metric names referenced here are validated against the prom-client registry
// by dashboard/__tests__/grafana/dashboard.test.ts — a panel referencing a
// non-existent series fails the test suite.

export function buildDashboard() {
  resetRefIds();
  nextId = 1;
  const panels = [];

  // ── Fleet health ─────────────────────────────────────────────────────────
  panels.push(row('Fleet health', 0));
  panels.push(
    stat('WS client connections', { h: 6, w: 6, x: 0, y: 1 }, [
      target('sum(skynet_ws_connections)', 'connections'),
    ]),
    stat('HTTP request rate', { h: 6, w: 6, x: 6, y: 1 }, [
      target('sum(rate(skynet_http_requests_total[5m]))', 'req/s'),
    ]),
    stat('HTTP 5xx rate', { h: 6, w: 6, x: 12, y: 1 }, [
      target(
        'sum(rate(skynet_http_requests_total{status=~"5.."}[5m]))',
        '5xx/s'
      ),
    ]),
    stat('Event loop lag (p50)', { h: 6, w: 6, x: 18, y: 1 }, [
      target('skynet_nodejs_nodejs_eventloop_lag_seconds', 'seconds'),
    ]),
    timeseries('HTTP requests by status', { h: 8, w: 12, x: 0, y: 7 }, [
      target(
        'sum by (status) (rate(skynet_http_requests_total[5m]))',
        '{{status}}'
      ),
    ]),
    timeseries('Errors by type', { h: 8, w: 12, x: 12, y: 7 }, [
      target('sum by (type) (rate(skynet_errors_total[5m]))', '{{type}}'),
    ])
  );

  // ── Ethstats ingest ──────────────────────────────────────────────────────
  panels.push(row('Ethstats ingest', 15));
  panels.push(
    timeseries('Ingest events by type', { h: 8, w: 12, x: 0, y: 16 }, [
      target(
        'sum by (event) (rate(skynet_ethstats_events_total[5m]))',
        '{{event}}'
      ),
    ]),
    timeseries('Blocks ingested', { h: 8, w: 12, x: 12, y: 16 }, [
      target(
        'sum(rate(skynet_ethstats_events_total{event="block"}[5m]))',
        'blocks/s'
      ),
    ])
  );

  // ── WebSocket server ─────────────────────────────────────────────────────
  panels.push(row('WebSocket server', 24));
  panels.push(
    timeseries('Open WS connections', { h: 8, w: 12, x: 0, y: 25 }, [
      target('skynet_ws_connections', 'connections'),
    ]),
    timeseries('Broadcasts by channel', { h: 8, w: 12, x: 12, y: 25 }, [
      target(
        'sum by (channel) (rate(skynet_ws_broadcasts_total[5m]))',
        '{{channel}}'
      ),
    ])
  );

  // ── DB pool ──────────────────────────────────────────────────────────────
  panels.push(row('DB pool', 33));
  panels.push(
    timeseries('Pool clients by state', { h: 8, w: 12, x: 0, y: 34 }, [
      target('skynet_db_pool_clients', '{{state}}'),
    ]),
    timeseries('DB query latency p95', { h: 8, w: 12, x: 12, y: 34 }, [
      target(
        'histogram_quantile(0.95, sum by (le, query) (rate(skynet_db_query_duration_ms_bucket[5m])))',
        '{{query}}'
      ),
    ])
  );

  // ── Alert engine ─────────────────────────────────────────────────────────
  panels.push(row('Alert engine', 42));
  panels.push(
    timeseries('Alerts fired by severity', { h: 8, w: 12, x: 0, y: 43 }, [
      target(
        'sum by (severity) (increase(skynet_alerts_fired_total[1h]))',
        '{{severity}}'
      ),
    ]),
    timeseries('Engine runs', { h: 8, w: 12, x: 12, y: 43 }, [
      target(
        'sum by (result) (rate(skynet_alert_engine_runs_total[5m]))',
        '{{result}}'
      ),
    ])
  );

  // ── Stats views latency ──────────────────────────────────────────────────
  panels.push(row('Stats views latency', 51));
  panels.push(
    timeseries('HTTP latency p95 by route', { h: 8, w: 12, x: 0, y: 52 }, [
      target(
        'histogram_quantile(0.95, sum by (le, route) (rate(skynet_http_request_duration_ms_bucket[5m])))',
        '{{route}}'
      ),
    ]),
    timeseries('HTTP latency p50 by route', { h: 8, w: 12, x: 12, y: 52 }, [
      target(
        'histogram_quantile(0.50, sum by (le, route) (rate(skynet_http_request_duration_ms_bucket[5m])))',
        '{{route}}'
      ),
    ])
  );

  // ── RPC probes ───────────────────────────────────────────────────────────
  panels.push(row('RPC probes', 60));
  panels.push(
    timeseries('Probe latency p95', { h: 8, w: 12, x: 0, y: 61 }, [
      target(
        'histogram_quantile(0.95, sum by (le, endpoint) (rate(skynet_rpc_probe_duration_ms_bucket[5m])))',
        '{{endpoint}}'
      ),
    ]),
    gauge('Probe success ratio (15m)', { h: 8, w: 12, x: 12, y: 61 }, [
      target(
        'sum by (endpoint) (rate(skynet_rpc_probes_total{result="ok"}[15m])) / sum by (endpoint) (rate(skynet_rpc_probes_total[15m]))',
        '{{endpoint}}'
      ),
    ], {
      fieldConfig: {
        defaults: { unit: 'percentunit', min: 0, max: 1 },
        overrides: [],
      },
    })
  );

  // ── Stall predictions ────────────────────────────────────────────────────
  panels.push(row('Stall predictions', 69));
  panels.push(
    timeseries('Predictions recorded by level', { h: 8, w: 12, x: 0, y: 70 }, [
      target(
        'sum by (level) (increase(skynet_stall_predictions_total[6h]))',
        '{{level}}'
      ),
    ]),
    stat('Predicted stalls (24h)', { h: 8, w: 12, x: 12, y: 70 }, [
      target(
        'sum(increase(skynet_stall_predictions_total{level="predicted"}[24h]))',
        'predicted'
      ),
    ])
  );

  return envelope(
    'skynet-overview',
    'SkyNet — Overview',
    'Fleet health, ethstats ingest, WS, DB pool, alert engine, stats latency, RPC probes and stall predictions. Generated by grafana/scripts/gen-grafana-dashboard.mjs (#501) — do not hand-edit.',
    panels
  );
}

/** Shared dashboard envelope: datasource variable, refresh, time range. */
function envelope(uid, title, description, panels, extraVars = []) {
  return {
    uid,
    title,
    description,
    tags: ['skynet', 'xdc', 'generated'],
    timezone: 'utc',
    editable: true,
    graphTooltip: 1,
    schemaVersion: 39,
    version: 1,
    refresh: '30s',
    time: { from: 'now-6h', to: 'now' },
    templating: {
      list: [
        {
          name: 'DS_PROMETHEUS',
          label: 'Prometheus datasource',
          type: 'datasource',
          query: 'prometheus',
          refresh: 1,
          regex: '',
          current: {},
        },
        ...extraVars,
      ],
    },
    annotations: { list: [] },
    links: [],
    panels,
  };
}

// ── Per-masternode dashboards (#1164) ─────────────────────────────────────────
// Series come from lib/masternode-metrics.ts (METRICS_MASTERNODE_ENABLED=true),
// labelled by `address` only. Validated against the registry by
// dashboard/__tests__/grafana/dashboard.test.ts.

const ADDR = 'address=~"$address"';
const addressVar = {
  name: 'address',
  label: 'Masternode',
  type: 'query',
  datasource: DS,
  query: { query: 'label_values(xdc_masternode_status, address)', refId: 'address' },
  definition: 'label_values(xdc_masternode_status, address)',
  refresh: 2,
  multi: true,
  includeAll: true,
  allValue: '.+',
  sort: 1,
  current: {},
};
const GEN_NOTE = 'Generated by grafana/scripts/gen-grafana-dashboard.mjs (#1164) — do not hand-edit.';

function percentFieldConfig(extra = {}) {
  return { defaults: { unit: 'percent', min: 0, max: 100, ...extra }, overrides: [] };
}

export function buildConsensusDashboard() {
  resetRefIds();
  nextId = 1;
  const panels = [
    row('Network', 0),
    stat('Epoch', { h: 5, w: 6, x: 0, y: 1 }, [target('max(xdc_chain_epoch_number)', 'epoch')]),
    stat('Round', { h: 5, w: 6, x: 6, y: 1 }, [target('max(xdc_chain_round)', 'round')]),
    stat('Active masternodes', { h: 5, w: 6, x: 12, y: 1 }, [target('count(xdc_masternode_status == 1)', 'active')]),
    stat('Penalized masternodes', { h: 5, w: 6, x: 18, y: 1 }, [target('count(xdc_masternode_status == -1)', 'penalized')]),
    row('Signing', 6),
    timeseries('Signing rate by masternode', { h: 9, w: 12, x: 0, y: 7 }, [
      target(`xdc_masternode_signing_rate{${ADDR}}`, '{{address}}'),
    ], { fieldConfig: percentFieldConfig() }),
    timeseries('Missed slots (round timeouts) by masternode', { h: 9, w: 12, x: 12, y: 7 }, [
      target(`xdc_masternode_round_timeouts{${ADDR}}`, '{{address}}'),
    ]),
    timeseries('Missed-seal streak (epochs)', { h: 8, w: 12, x: 0, y: 16 }, [
      target(`skynet_masternode_missed_seal_streak{${ADDR}}`, '{{address}}'),
    ]),
    timeseries('Lowest signing rate (bottom 10)', { h: 8, w: 12, x: 12, y: 16 }, [
      target('bottomk(10, xdc_masternode_signing_rate)', '{{address}}'),
    ], { fieldConfig: percentFieldConfig() }),
    row('Status and penalties', 24),
    timeseries('Status (1 active, 0 standby, -1 penalized)', { h: 8, w: 12, x: 0, y: 25 }, [
      target(`xdc_masternode_status{${ADDR}}`, '{{address}}'),
    ]),
    timeseries('Penalty events (lifetime)', { h: 8, w: 12, x: 12, y: 25 }, [
      target(`xdc_masternode_penalties{${ADDR}}`, '{{address}}'),
    ]),
  ];
  return envelope(
    'skynet-consensus',
    'SkyNet — Validator consensus',
    `Per-masternode signing rate, missed slots, status and penalties. ${GEN_NOTE}`,
    panels,
    [addressVar]
  );
}

export function buildOperatorDashboard() {
  resetRefIds();
  nextId = 1;
  const panels = [
    row('Selected masternodes', 0),
    stat('Signing rate (avg)', { h: 5, w: 6, x: 0, y: 1 }, [
      target(`avg(xdc_masternode_signing_rate{${ADDR}})`, 'signing'),
    ], { fieldConfig: percentFieldConfig() }),
    stat('Stake (XDC)', { h: 5, w: 6, x: 6, y: 1 }, [
      target(`sum(xdc_masternode_stake_xdc{${ADDR}})`, 'stake'),
    ]),
    stat('Rewards (XDC, lifetime)', { h: 5, w: 6, x: 12, y: 1 }, [
      target(`sum(xdc_masternode_rewards_total{${ADDR}})`, 'rewards'),
    ]),
    stat('Penalty events', { h: 5, w: 6, x: 18, y: 1 }, [
      target(`sum(xdc_masternode_penalties{${ADDR}})`, 'penalties'),
    ]),
    row('Trends', 6),
    timeseries('Signing rate', { h: 8, w: 12, x: 0, y: 7 }, [
      target(`xdc_masternode_signing_rate{${ADDR}}`, '{{address}}'),
    ], { fieldConfig: percentFieldConfig() }),
    timeseries('Stake (XDC)', { h: 8, w: 12, x: 12, y: 7 }, [
      target(`xdc_masternode_stake_xdc{${ADDR}}`, '{{address}}'),
    ]),
    timeseries('Missed-seal streak and solo-miss epochs', { h: 8, w: 24, x: 0, y: 15 }, [
      target(`skynet_masternode_missed_seal_streak{${ADDR}}`, 'streak {{address}}'),
      target(`skynet_masternode_solo_miss_epochs{${ADDR}}`, 'solo {{address}}'),
    ]),
  ];
  return envelope(
    'skynet-operator',
    'SkyNet — Operator view',
    `Per-operator view: pick one or more masternode addresses. ${GEN_NOTE}`,
    panels,
    [addressVar]
  );
}

export function buildRewardsDashboard() {
  resetRefIds();
  nextId = 1;
  const panels = [
    row('Rewards', 0),
    stat('Fleet rewards (XDC, lifetime)', { h: 5, w: 8, x: 0, y: 1 }, [
      target('sum(xdc_masternode_rewards_total)', 'rewards'),
    ]),
    stat('Total stake (XDC)', { h: 5, w: 8, x: 8, y: 1 }, [target('sum(xdc_masternode_stake_xdc)', 'stake')]),
    stat('Masternodes reporting rewards', { h: 5, w: 8, x: 16, y: 1 }, [
      target('count(xdc_masternode_rewards_total)', 'masternodes'),
    ]),
    timeseries('Lifetime rewards by masternode', { h: 9, w: 12, x: 0, y: 6 }, [
      target(`xdc_masternode_rewards_total{${ADDR}}`, '{{address}}'),
    ]),
    timeseries('Reward accrual rate (XDC / hour)', { h: 9, w: 12, x: 12, y: 6 }, [
      target(`increase(xdc_masternode_rewards_total{${ADDR}}[1h])`, '{{address}}'),
    ]),
    timeseries('Top 10 by rewards', { h: 8, w: 24, x: 0, y: 15 }, [
      target('topk(10, xdc_masternode_rewards_total)', '{{address}}'),
    ]),
  ];
  return envelope(
    'skynet-rewards',
    'SkyNet — Rewards',
    `Reward-ledger totals per masternode. ${GEN_NOTE}`,
    panels,
    [addressVar]
  );
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const ALL = [
  ['skynet-overview.json', buildDashboard],
  ['skynet-consensus.json', buildConsensusDashboard],
  ['skynet-operator.json', buildOperatorDashboard],
  ['skynet-rewards.json', buildRewardsDashboard],
];

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  // --out PATH redirects the overview dashboard only (used by tests); the
  // per-masternode dashboards always land next to the default directory.
  const outIdx = args.indexOf('--out');
  const dir = dirname(DEFAULT_OUT);
  let failed = false;

  for (const [file, build] of ALL) {
    const out = file === 'skynet-overview.json' && outIdx >= 0 ? resolve(args[outIdx + 1]) : resolve(dir, file);
    const json = JSON.stringify(build(), null, 2) + '\n';
    if (check) {
      let current = null;
      try {
        current = readFileSync(out, 'utf8');
      } catch {
        // missing counts as stale
      }
      if (current !== json) {
        console.error(`STALE: ${out} is missing or differs from generator output — run: node grafana/scripts/gen-grafana-dashboard.mjs`);
        failed = true;
      } else {
        console.log(`OK: ${out} is up to date`);
      }
      continue;
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, json);
    console.log(`wrote ${out} (${json.length} bytes)`);
  }
  if (failed) process.exit(1);
}

// Run only when invoked directly, not when imported by tests.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
