#!/usr/bin/env node
/**
 * Synthetic heartbeat load generator (#1135). STAGING ONLY.
 *
 * Simulates N agents POSTing to /api/v1/nodes/heartbeat and prints a JSON
 * report (accepted, rejected, latency p50/p95/p99).
 *
 *   LOADGEN_API_KEY=... node scripts/ingest-load-gen.mjs \
 *     --target https://staging.example.com --nodes 200 --interval-ms 5000 \
 *     --duration 60 --client-mix geth=60,erigon=30,reth=10 --bad-ratio 0.05
 *
 * Refuses to run without --target, and refuses production hosts
 * (stats.xdcindia.com, skynet.xdcindia.com, plus LOADGEN_DENY_HOSTS=a,b)
 * unless --i-know is passed. The API key is read from the environment only.
 */
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_DENY_HOSTS = ['stats.xdcindia.com', 'skynet.xdcindia.com'];

export function denyList(env = process.env) {
  return [...DEFAULT_DENY_HOSTS, ...(env.LOADGEN_DENY_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)];
}

export function isDeniedHost(target, deny = denyList()) {
  const host = new URL(target).hostname.toLowerCase();
  return deny.some((d) => host === d || host.endsWith(`.${d}`));
}

/** "geth=60,erigon=30" -> [['geth',60],['erigon',30]] */
export function parseClientMix(s) {
  const mix = s.split(',').map((p) => {
    const [name, w] = p.split('=');
    return [name.trim(), Number(w ?? 1)];
  });
  if (!mix.length || mix.some(([n, w]) => !n || !(w > 0))) throw new Error(`bad --client-mix: ${s}`);
  return mix;
}

export function pickClient(mix, r = Math.random()) {
  const total = mix.reduce((a, [, w]) => a + w, 0);
  let x = r * total;
  for (const [name, w] of mix) if ((x -= w) < 0) return name;
  return mix[mix.length - 1][0];
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** A valid heartbeat for a fake node; `bad` makes it fail schema validation. */
export function buildPayload(node, bad, tick = 0) {
  return {
    nodeId: bad ? 'not-a-uuid' : node.id,
    blockHeight: 1_000_000 + tick,
    peerCount: 20 + (tick % 10),
    network: 'loadgen',
    chainId: node.chainId,
    syncing: false,
    clientType: node.client,
    clientVersion: '0.0.0-loadgen',
    system: { cpuPercent: 10 + (tick % 50), memoryPercent: 40, diskPercent: 30 },
  };
}

export function makeNodes(n, mix) {
  return Array.from({ length: n }, () => ({
    id: crypto.randomUUID(),
    client: pickClient(mix),
    chainId: 900000 + Math.floor(Math.random() * 99999),
  }));
}

export async function run(opts, fetchImpl = fetch) {
  const url = new URL(opts.path, opts.target).toString();
  const nodes = makeNodes(opts.nodes, opts.mix);
  const lat = [];
  const stats = { sent: 0, accepted: 0, rejected: 0, errors: 0, bad_sent: 0 };
  const deadline = Date.now() + opts.duration * 1000;
  const headers = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;

  async function loop(node, i) {
    await new Promise((r) => setTimeout(r, (i / opts.nodes) * opts.intervalMs)); // spread start
    for (let tick = 0; Date.now() < deadline; tick++) {
      const bad = Math.random() < opts.badRatio;
      const t0 = performance.now();
      stats.sent++;
      if (bad) stats.bad_sent++;
      try {
        const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(buildPayload(node, bad, tick)) });
        lat.push(performance.now() - t0);
        res.ok ? stats.accepted++ : stats.rejected++;
      } catch {
        stats.errors++;
      }
      await new Promise((r) => setTimeout(r, opts.intervalMs));
    }
  }
  await Promise.all(nodes.map(loop));
  lat.sort((a, b) => a - b);
  return {
    target: opts.target,
    nodes: opts.nodes,
    duration_s: opts.duration,
    ...stats,
    latency_ms: { p50: percentile(lat, 50), p95: percentile(lat, 95), p99: percentile(lat, 99) },
  };
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      target: { type: 'string' },
      path: { type: 'string', default: '/api/v1/nodes/heartbeat' },
      nodes: { type: 'string', default: '50' },
      'interval-ms': { type: 'string', default: '5000' },
      'client-mix': { type: 'string', default: 'geth=60,erigon=20,reth=10,nethermind=10' },
      'bad-ratio': { type: 'string', default: '0' },
      duration: { type: 'string', default: '60' },
      'i-know': { type: 'boolean', default: false },
    },
  });
  if (!v.target) {
    console.error('--target <url> is required (use a STAGING dashboard only)');
    process.exit(2);
  }
  if (isDeniedHost(v.target) && !v['i-know']) {
    console.error(`Refusing to load-test production host ${new URL(v.target).hostname}. Pass --i-know to override.`);
    process.exit(2);
  }
  const badRatio = Number(v['bad-ratio']);
  if (!(badRatio >= 0 && badRatio <= 1)) {
    console.error('--bad-ratio must be between 0 and 1');
    process.exit(2);
  }
  const report = await run({
    target: v.target,
    path: v.path,
    nodes: Number(v.nodes),
    intervalMs: Number(v['interval-ms']),
    duration: Number(v.duration),
    badRatio,
    mix: parseClientMix(v['client-mix']),
    apiKey: process.env.LOADGEN_API_KEY,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
