/**
 * #1174 — block-processing performance samples parsed from client logs by the
 * agent (agent/blockperf.go) and sent as the optional heartbeat field
 * `block_perf`. Validation never throws: a malformed sample is dropped, never
 * rejects the heartbeat.
 */

export const MAX_BLOCK_PERF_SAMPLES = 20;

export interface BlockPerfSample {
  client: string;
  block_number?: number;
  exec_ms?: number;
  mgas_per_sec?: number;
  ts?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function num(v: unknown, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
}

export function parseBlockPerf(raw: unknown): BlockPerfSample[] {
  if (!Array.isArray(raw)) return [];
  const out: BlockPerfSample[] = [];
  for (const item of raw.slice(0, MAX_BLOCK_PERF_SAMPLES)) {
    if (!isObj(item) || typeof item.client !== 'string') continue;
    const client = item.client.toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,15}$/.test(client)) continue;
    const exec_ms = num(item.exec_ms, 3_600_000);
    const mgas_per_sec = num(item.mgas_per_sec, 100_000);
    if (exec_ms === undefined && mgas_per_sec === undefined) continue; // unknown format: nothing measured
    const s: BlockPerfSample = { client };
    const bn = num(item.block_number, Number.MAX_SAFE_INTEGER);
    if (bn !== undefined) s.block_number = Math.floor(bn);
    if (exec_ms !== undefined) s.exec_ms = exec_ms;
    if (mgas_per_sec !== undefined) s.mgas_per_sec = mgas_per_sec;
    if (typeof item.ts === 'string' && !Number.isNaN(Date.parse(item.ts))) s.ts = item.ts;
    out.push(s);
  }
  return out;
}
