/**
 * #772 — contract tests for lib/heartbeat-normalize.
 *
 * The Go agent (agent/main.go) posts a flat snake_case heartbeat body; both
 * heartbeat routes read a nested camelCase shape. Nothing bridged the two, so
 * the whole #699 host-I/O metric family was dropped on ingestion and the
 * primary route rejected the body for a missing `nodeId`.
 *
 * These tests pin the contract in both directions and include a drift guard
 * that reads agent/main.go directly, so adding a field to the Go struct without
 * handling it here fails the suite rather than silently losing data again.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';
import { normalizeHeartbeatBody } from '@/lib/heartbeat-normalize';

/**
 * A verbatim Go-agent heartbeat body. Field names and nesting mirror the
 * `Heartbeat` struct's json tags in agent/main.go — flat, snake_case, with
 * `os` as a bare string.
 */
const AGENT_PAYLOAD = {
  node_id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
  timestamp: '2026-07-27T15:09:50Z',
  os: 'linux',
  arch: 'amd64',
  cpu_pct: 12.5,
  mem_pct: 48.2,
  mem_used_gb: 7.7,
  mem_total_gb: 16,
  disk_pct: 61.4,
  disk_used_gb: 614,
  disk_total_gb: 1000,
  disk_read_bps: 1024,
  disk_write_bps: 2048,
  disk_iops: 42,
  net_rx_bps: 5000,
  net_tx_bps: 6000,
  version: 'v1.4.2',
  block_height: 91234567,
  peer_count: 18,
  is_syncing: false,
  sync_progress: 100,
  rpc_latency_ms: 37,
};

describe('normalizeHeartbeatBody — Go agent flat snake_case payload', () => {
  it('lifts the #699 host I/O and bandwidth family into system.*', () => {
    const out = normalizeHeartbeatBody(AGENT_PAYLOAD) as any;

    // These five are the fields that were silently discarded before #772.
    expect(out.system.diskReadBps).toBe(1024);
    expect(out.system.diskWriteBps).toBe(2048);
    expect(out.system.diskIops).toBe(42);
    expect(out.system.netRxBps).toBe(5000);
    expect(out.system.netTxBps).toBe(6000);
  });

  it('maps the core resource metrics into system.*', () => {
    const out = normalizeHeartbeatBody(AGENT_PAYLOAD) as any;
    expect(out.system.cpuPercent).toBe(12.5);
    expect(out.system.memoryPercent).toBe(48.2);
    expect(out.system.diskPercent).toBe(61.4);
    expect(out.system.diskUsedGb).toBe(614);
    expect(out.system.diskTotalGb).toBe(1000);
  });

  it('maps node_id to the nodeId the primary route requires', () => {
    const out = normalizeHeartbeatBody(AGENT_PAYLOAD) as any;
    expect(out.nodeId).toBe('3f2504e0-4f89-11d3-9a0c-0305e82c3301');
  });

  it('maps the chain-health scalars', () => {
    const out = normalizeHeartbeatBody(AGENT_PAYLOAD) as any;
    expect(out.blockHeight).toBe(91234567);
    expect(out.peerCount).toBe(18);
    expect(out.isSyncing).toBe(false);
    expect(out.syncProgress).toBe(100);
    expect(out.rpcLatencyMs).toBe(37);
  });

  it('lifts the bare os string into the object shape the schema expects', () => {
    const out = normalizeHeartbeatBody(AGENT_PAYLOAD) as any;
    expect(out.os).toEqual({ type: 'linux', arch: 'amd64' });
  });

  it('#837: maps peer_details to the peerDetails key the heartbeat writer reads', () => {
    const peerDetails = {
      peers: [
        { ip: '1.2.3.4', client: 'geth', clientVersion: 'geth/v1.10.26', caps: ['eth/66'], direction: 'outbound' },
      ],
      diversity: { geth: 1, erigon: 0, nethermind: 0, reth: 0, unknown: 0 },
    };
    const out = normalizeHeartbeatBody({ nodeId: 'x', peer_details: peerDetails }) as any;
    expect(out.peerDetails).toEqual(peerDetails);
  });

  it('#837: canonical peerDetails wins over a snake_case duplicate', () => {
    const canonical = { peers: [{ ip: 'canonical' }] };
    const out = normalizeHeartbeatBody({
      nodeId: 'x',
      peerDetails: canonical,
      peer_details: { peers: [{ ip: 'snake-loses' }] },
    }) as any;
    expect(out.peerDetails).toBe(canonical);
  });
});

describe('normalizeHeartbeatBody — canonical payloads are not disturbed', () => {
  it('passes an already-canonical body through with its values intact', () => {
    const canonical = {
      nodeId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      blockHeight: 5,
      system: { cpuPercent: 1.5, diskIops: 7 },
      os: { type: 'linux', release: '6.8.0', arch: 'arm64', kernel: 'x' },
    };
    const out = normalizeHeartbeatBody(canonical) as any;
    expect(out.nodeId).toBe(canonical.nodeId);
    expect(out.blockHeight).toBe(5);
    expect(out.system).toEqual({ cpuPercent: 1.5, diskIops: 7 });
    expect(out.os).toEqual(canonical.os);
  });

  it('lets canonical values win over snake_case duplicates', () => {
    const out = normalizeHeartbeatBody({
      nodeId: 'canonical-wins',
      node_id: 'snake-loses',
      system: { diskIops: 99 },
      disk_iops: 1,
    }) as any;
    expect(out.nodeId).toBe('canonical-wins');
    expect(out.system.diskIops).toBe(99);
  });

  it('does not invent a system object when no metrics are present', () => {
    const out = normalizeHeartbeatBody({ nodeId: 'x', blockHeight: 1 }) as any;
    expect(out.system).toBeUndefined();
  });

  it('ignores non-finite and non-numeric metric values so validation still catches them', () => {
    const out = normalizeHeartbeatBody({
      nodeId: 'x',
      cpu_pct: 'not-a-number',
      disk_iops: Number.NaN,
      net_rx_bps: 12,
    }) as any;
    expect(out.system.cpuPercent).toBeUndefined();
    expect(out.system.diskIops).toBeUndefined();
    expect(out.system.netRxBps).toBe(12);
  });

  it('returns non-object input untouched', () => {
    expect(normalizeHeartbeatBody(null)).toBeNull();
    expect(normalizeHeartbeatBody('nope')).toBe('nope');
    expect(normalizeHeartbeatBody([1, 2])).toEqual([1, 2]);
  });

  it('lifts the agent virtual flag into os.virtual (#1155)', () => {
    const out = normalizeHeartbeatBody({ node_id: 'x', os: 'linux', virtual: true }) as any;
    expect(out.os).toEqual({ type: 'linux', virtual: true });
  });

  it('preserves config_drift, which the route schema already dual-accepts', () => {
    const drift = { baselineHash: 'a', effectiveHash: 'b' };
    const out = normalizeHeartbeatBody({ nodeId: 'x', config_drift: drift }) as any;
    expect(out.config_drift).toEqual(drift);
  });
});

describe('#772 drift guard — agent/main.go Heartbeat struct', () => {
  /**
   * Every json tag on the Go Heartbeat struct must be either mapped by the
   * normalizer or listed here as deliberately unmapped. This is what stops a
   * new agent field from being silently dropped in future.
   */
  const DELIBERATELY_UNMAPPED = new Set([
    // Ingestion stamps its own collected_at; the agent's clock is not trusted.
    'timestamp',
    // #1149: read directly by the heartbeat schema (clock-skew derivation), no renaming needed.
    'sent_at',
    'replay',
    // #1174: read directly by the heartbeat schema (parseBlockPerf → node_exec_metrics), no renaming needed.
    'block_perf',
    // Lifted into os.arch alongside the `os` string.
    'arch',
    // The *agent's* build version, not the node's client version. Mapping it to
    // clientVersion would mislabel the node's client.
    'version',
    // No column for these on node_metrics today (only disk_used_gb/total_gb).
    'mem_used_gb',
    'mem_total_gb',
    // Sub-objects the route schema does not model yet. Tracked separately —
    // these need columns/tables before normalizing them would achieve
    // anything, so they are out of scope for #772.
    'snapshot',
    'xdc_client',
    'custom_checks',
    'high_res',
  ]);

  /** Tags handled by the normalizer or already dual-accepted by the schema. */
  const HANDLED = new Set([
    'node_id', 'os', 'virtual', 'cpu_pct', 'mem_pct', 'disk_pct', 'disk_used_gb',
    'disk_total_gb', 'disk_read_bps', 'disk_write_bps', 'disk_iops',
    'net_rx_bps', 'net_tx_bps', 'block_height', 'peer_count', 'is_syncing',
    'sync_progress', 'rpc_latency_ms', 'config_drift',
    // #837: peer_details -> peerDetails (key rename only, see the two tests
    // above and agent/xdc_health.go's PeerDetail/PeerDiversity).
    'peer_details',
    // #1170/#1179-#1184: host_health -> hostHealth (key rename; lib/host-health.ts validates).
    'host_health',
  ]);

  function heartbeatStructTags(): string[] {
    const src = readFileSync(
      path.resolve(__dirname, '../../../agent/main.go'),
      'utf8'
    );
    const start = src.indexOf('type Heartbeat struct {');
    expect(start, 'Heartbeat struct not found in agent/main.go').toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf('\n}', start));
    return [...body.matchAll(/json:"([^",]+)/g)]
      .map((m) => m[1])
      .filter((tag): tag is string => typeof tag === 'string');
  }

  it('accounts for every json tag on the Go struct', () => {
    const unaccounted = heartbeatStructTags().filter(
      (tag) => !HANDLED.has(tag) && !DELIBERATELY_UNMAPPED.has(tag)
    );
    expect(
      unaccounted,
      `agent/main.go gained heartbeat field(s) ${JSON.stringify(unaccounted)} that ` +
        'lib/heartbeat-normalize.ts does not map. Map them, or add them to ' +
        'DELIBERATELY_UNMAPPED with a reason — see #772.'
    ).toEqual([]);
  });

  /**
   * Internal consistency, deliberately NOT coupled to the Go struct's current
   * field set: the agent gains and loses fields across branches (e.g. the #416
   * chain-health fields exist on some branches and not others), so asserting
   * HANDLED ⊆ current-tags makes this suite fail depending on which branch
   * agent/main.go happens to be on. Instead, assert the normalizer genuinely
   * maps every key HANDLED claims — that is what HANDLED is asserting, and it
   * holds regardless of what the agent currently emits.
   */
  it('actually normalizes every key it claims to handle', () => {
    const unmapped: string[] = [];
    for (const tag of HANDLED) {
      if (tag === 'config_drift') continue; // passthrough, dual-accepted by the route schema
      // peer_details is only renamed when it's a plain object (see the
      // normalizer's isPlainObject guard); a bare `1` would never "land"
      // and produce a false failure here, same reasoning as `os`.
      const value = tag === 'os' ? 'linux' : tag === 'virtual' ? true : tag === 'peer_details' || tag === 'host_health' ? { peers: [] } : 1;
      const out = normalizeHeartbeatBody({ [tag]: value }) as any;
      // The raw snake_case key must have produced a canonical destination —
      // either a top-level camelCase key or an entry under system/os.
      const landed =
        Object.keys(out).some((k) => k !== tag && k !== 'system' && k !== 'os') ||
        (out.system && Object.keys(out.system).length > 0) ||
        (out.os && typeof out.os === 'object');
      if (!landed) unmapped.push(tag);
    }
    expect(
      unmapped,
      `HANDLED lists key(s) ${JSON.stringify(unmapped)} that lib/heartbeat-normalize.ts ` +
        'does not actually map. Either map them or remove them from HANDLED.'
    ).toEqual([]);
  });
});
