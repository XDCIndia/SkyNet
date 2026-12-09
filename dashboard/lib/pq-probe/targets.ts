/**
 * Which endpoints the rpc_tls probe contacts. Configuration only: no host appears in the repository.
 *   - the chain's RPC URL that SkyNet already reads (PQ_DECLARATIONS[chain].rpcEnvKey), labelled `rpc`
 *   - PQ_TLS_TARGETS: comma-separated `chainId:label=https://host[:port][/path]`, for example the CDN-fronted name
 * Only https URLs are accepted; anything else is skipped and counted, never logged with its URL.
 */
import { PQ_DECLARATIONS } from '../pq-declarations';
import { parseProbeUrl } from './tls';

export interface ProbeTargetCfg { chainId: number; label: string; url: string }
export interface ProbeTargets { targets: ProbeTargetCfg[]; skipped: number }

const EXTRA = /^(\d{1,12}):([a-z0-9_-]{1,32})=(\S+)$/;

export function probeTargets(env: Record<string, string | undefined> = process.env): ProbeTargets {
  const targets: ProbeTargetCfg[] = [];
  let skipped = 0;
  const add = (t: ProbeTargetCfg) => {
    if (!parseProbeUrl(t.url) || targets.some((x) => x.chainId === t.chainId && x.label === t.label)) { skipped++; return; }
    targets.push(t);
  };
  for (const d of Object.values(PQ_DECLARATIONS)) {
    if (!d.tlsProbe || !d.rpcEnvKey) continue;
    const url = env[d.rpcEnvKey]?.split(',')[0]?.trim();
    if (url) add({ chainId: d.chainId, label: 'rpc', url });
  }
  for (const part of (env.PQ_TLS_TARGETS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = EXTRA.exec(part);
    const chainId = m ? Number(m[1]) : NaN;
    if (!m || !PQ_DECLARATIONS[chainId]?.tlsProbe) { skipped++; continue; }
    add({ chainId, label: m[2]!, url: m[3]! });
  }
  return { targets, skipped };
}
