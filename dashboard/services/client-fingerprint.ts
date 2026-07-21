/**
 * Cross-Client Consensus Fingerprint
 *
 * Compares the configured XDC client endpoints (Geth / Erigon / Nethermind /
 * Reth) side-by-side: latest block, block hash at confirmation depth, RPC
 * latency, peer count, and client version. If any reachable client reports a
 * different hash at the confirmed block, the network may be splitting — the
 * page goes red.
 *
 * Operators configure endpoints via env:
 *   GETH_RPC_URL, ERIGON_RPC_URL, NETHERMIND_RPC_URL, RETH_RPC_URL
 */
import { queryAll } from '@/lib/db';

const CONFIRMATION_DEPTH = 6;
const PROBE_TIMEOUT_MS = 6000;
const CACHE_TTL_MS = 10_000;

export interface ClientProbe {
  name: string;
  type: 'geth' | 'erigon' | 'nethermind' | 'reth';
  rpcUrl: string;
  online: boolean;
  blockNumber: number | null;
  latestHash: string | null;
  confirmedHash: string | null;
  latencyMs: number | null;
  peerCount: number | null;
  clientVersion: string | null;
  error?: string;
}

export interface FingerprintState {
  status: 'agree' | 'diverged' | 'degraded' | 'offline';
  referenceBlock: number | null;
  confirmationDepth: number;
  clients: ClientProbe[];
  reachableCount: number;
  divergentClients: string[];
  fleetDistribution: { clientType: string; count: number }[];
  recentDivergences: {
    id: string;
    title: string;
    severity: string;
    detectedAt: string;
    status: string;
  }[];
  checkedAt: string;
}

interface ClientConfig {
  name: string;
  type: ClientProbe['type'];
  rpcUrl: string;
}

function getClientConfigs(): ClientConfig[] {
  return [
    { name: 'Geth', type: 'geth', rpcUrl: process.env.GETH_RPC_URL || 'http://localhost:8545' },
    { name: 'Erigon', type: 'erigon', rpcUrl: process.env.ERIGON_RPC_URL || 'http://localhost:8546' },
    { name: 'Nethermind', type: 'nethermind', rpcUrl: process.env.NETHERMIND_RPC_URL || 'http://localhost:8547' },
    { name: 'Reth', type: 'reth', rpcUrl: process.env.RETH_RPC_URL || 'http://localhost:8548' },
  ];
}

async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Public RPC WAFs reject Node/undici's default UA with an HTML challenge
      'User-Agent': 'XDC-SkyNet/0.3 (+https://xdc.openscan.ai)',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.result;
}

async function probeClient(config: ClientConfig, confirmedBlock: number | null): Promise<ClientProbe> {
  const base: ClientProbe = {
    name: config.name,
    type: config.type,
    rpcUrl: config.rpcUrl,
    online: false,
    blockNumber: null,
    latestHash: null,
    confirmedHash: null,
    latencyMs: null,
    peerCount: null,
    clientVersion: null,
  };

  try {
    const start = Date.now();
    const blockHex = (await rpc(config.rpcUrl, 'eth_blockNumber', [])) as string;
    base.latencyMs = Date.now() - start;
    base.blockNumber = parseInt(blockHex, 16);
    base.online = true;

    const [block, version, peers] = await Promise.all([
      rpc(config.rpcUrl, 'eth_getBlockByNumber', ['latest', false]).catch(() => null),
      rpc(config.rpcUrl, 'web3_clientVersion', []).catch(() => null),
      rpc(config.rpcUrl, 'net_peerCount', []).catch(() => null),
    ]);

    const b = block as { hash?: string } | null;
    base.latestHash = b?.hash ?? null;
    base.clientVersion = (version as string | null) ?? null;
    base.peerCount = peers ? parseInt(peers as string, 16) : null;

    if (confirmedBlock !== null && base.blockNumber !== null && base.blockNumber >= confirmedBlock) {
      const confirmed = (await rpc(config.rpcUrl, 'eth_getBlockByNumber', [
        `0x${confirmedBlock.toString(16)}`,
        false,
      ]).catch(() => null)) as { hash?: string } | null;
      base.confirmedHash = confirmed?.hash ?? null;
    }
  } catch (err) {
    base.error = (err as Error).message;
  }

  return base;
}

const cache = new Map<string, { data: FingerprintState; ts: number }>();

export async function getClientFingerprint(): Promise<FingerprintState> {
  const cached = cache.get('fingerprint');
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const configs = getClientConfigs();

  // First pass: block numbers only, to compute the comparison reference
  const heights = await Promise.all(
    configs.map(async (c) => {
      try {
        const hex = (await rpc(c.rpcUrl, 'eth_blockNumber', [])) as string;
        return parseInt(hex, 16);
      } catch {
        return 0;
      }
    })
  );
  const reachableHeights = heights.filter((h) => h > 0);
  const referenceBlock =
    reachableHeights.length > 0 ? Math.min(...reachableHeights) - CONFIRMATION_DEPTH : null;

  // Second pass: full probe
  const clients = await Promise.all(configs.map((c) => probeClient(c, referenceBlock)));

  const withConfirmed = clients.filter((c) => c.confirmedHash);
  const uniqueHashes = new Set(withConfirmed.map((c) => c.confirmedHash!.toLowerCase()));
  const majorityHash =
    withConfirmed.length > 0
      ? [...uniqueHashes]
          .map(
            (h) =>
              [
                h,
                withConfirmed.filter((c) => c.confirmedHash!.toLowerCase() === h).length,
              ] as const
          )
          .sort((a, b) => b[1] - a[1])[0]?.[0]
      : null;

  const divergentClients =
    majorityHash && uniqueHashes.size > 1
      ? withConfirmed
          .filter((c) => c.confirmedHash!.toLowerCase() !== majorityHash)
          .map((c) => c.name)
      : [];

  const reachableCount = clients.filter((c) => c.online).length;
  const status: FingerprintState['status'] =
    reachableCount === 0
      ? 'offline'
      : uniqueHashes.size > 1
        ? 'diverged'
        : reachableCount < 2
          ? 'degraded'
          : 'agree';

  const [fleetRows, incidentRows] = await Promise.all([
    queryAll<{ client_type: string | null; count: string }>(
      `SELECT COALESCE(client_type, 'unknown') AS client_type, COUNT(*)::text AS count
       FROM skynet.nodes
       WHERE is_active = true
       GROUP BY 1
       ORDER BY 2 DESC`
    ).catch(() => []),
    queryAll<{ id: string; title: string; severity: string; detected_at: string; status: string }>(
      `SELECT id, title, severity, detected_at, status
       FROM skynet.incidents
       WHERE type = 'fork_detected' AND detected_at > NOW() - INTERVAL '24 hours'
       ORDER BY detected_at DESC
       LIMIT 10`
    ).catch(() => []),
  ]);

  const state: FingerprintState = {
    status,
    referenceBlock,
    confirmationDepth: CONFIRMATION_DEPTH,
    clients,
    reachableCount,
    divergentClients,
    fleetDistribution: fleetRows.map((r) => ({
      clientType: r.client_type || 'unknown',
      count: Number(r.count),
    })),
    recentDivergences: incidentRows.map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      detectedAt: i.detected_at,
      status: i.status,
    })),
    checkedAt: new Date().toISOString(),
  };

  cache.set('fingerprint', { data: state, ts: Date.now() });
  return state;
}
