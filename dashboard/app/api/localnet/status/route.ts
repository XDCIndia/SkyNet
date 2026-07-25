import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * GET /api/localnet/status — local dev-network showcase (ItWorksinMyLocal).
 *
 * Mirrors the `status.sh` shell script (XDCIndia/ItWorksinMyLocal PR #89):
 * polls the well-known localhost JSON-RPC ports of a local XDC test network
 * and derives per-node status: DOWN / WRONG_NET / RUNNING / SYNCING / STUCK.
 *
 * Local-dev tooling only — no auth, results cached in-memory for 2s so a
 * dashboard full of tabs doesn't 12×-fan-out RPC calls.
 *
 * Env overrides:
 *   LOCALNET_RPC_HOST  — base host (default 127.0.0.1)
 *   LOCALNET_RPC_PORTS — JSON array of node defs replacing the default map
 */

type Role = 'sealer' | 'mixed' | 'join';

interface NodeDef {
  name: string;
  port: number;
  role: Role;
  client: string;
}

type NodeStatus = 'DOWN' | 'WRONG_NET' | 'RUNNING' | 'SYNCING' | 'STUCK';

interface NodeReport {
  name: string;
  port: number;
  role: Role;
  client: string;
  blockNumber: number | null;
  peers: number | null;
  syncing: boolean;
  chainId: number | null;
  clientVersion: string | null;
  status: NodeStatus;
}

const DEFAULT_NODES: NodeDef[] = [
  // Sealers (run.sh)
  { name: 'local-oldxdc-1', port: 8545, role: 'sealer', client: 'oldxdc' },
  { name: 'local-oldxdc-2', port: 8546, role: 'sealer', client: 'oldxdc' },
  { name: 'local-oldxdc-3', port: 8547, role: 'sealer', client: 'oldxdc' },
  { name: 'local-oldxdc-4', port: 8548, role: 'sealer', client: 'oldxdc' },
  // Mixed follower (node 5, modern geth)
  { name: 'local-geth-5', port: 8549, role: 'mixed', client: 'geth' },
  // join.sh clients
  { name: 'join-oldxdc', port: 9645, role: 'join', client: 'oldxdc' },
  { name: 'join-geth', port: 9745, role: 'join', client: 'geth' },
  { name: 'join-erigon', port: 9845, role: 'join', client: 'erigon' },
  { name: 'join-besu', port: 9945, role: 'join', client: 'besu' },
  { name: 'join-nethermind', port: 10045, role: 'join', client: 'nethermind' },
  { name: 'join-reth', port: 10145, role: 'join', client: 'reth' },
  { name: 'join-xone', port: 10245, role: 'join', client: 'xone' },
];

const RPC_METHODS = [
  'eth_blockNumber',
  'net_peerCount',
  'eth_syncing',
  'eth_chainId',
  'web3_clientVersion',
] as const;

const RPC_TIMEOUT_MS = 2000;
const CACHE_TTL_MS = 2000;

// ─── In-memory cache (module level) ─────────────────────────────────────────

interface StatusPayload {
  localChainId: number | null;
  tip: number | null;
  nodes: NodeReport[];
  timestamp: string;
}

let cache: { payload: StatusPayload; expiresAt: number } | null = null;
let inflight: Promise<StatusPayload> | null = null;

// ─── Node definitions (env-overridable) ──────────────────────────────────────

function getNodes(): NodeDef[] {
  const raw = process.env['LOCALNET_RPC_PORTS'];
  if (!raw) return DEFAULT_NODES;
  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(
        n =>
          n &&
          typeof n.name === 'string' &&
          typeof n.port === 'number' &&
          (n.role === 'sealer' || n.role === 'mixed' || n.role === 'join') &&
          typeof n.client === 'string'
      )
    ) {
      return parsed as NodeDef[];
    }
    console.warn('[localnet] LOCALNET_RPC_PORTS failed validation, using defaults');
  } catch {
    console.warn('[localnet] LOCALNET_RPC_PORTS is not valid JSON, using defaults');
  }
  return DEFAULT_NODES;
}

function getHost(): string {
  const host = process.env['LOCALNET_RPC_HOST'];
  return host && host.trim() !== '' ? host.trim() : '127.0.0.1';
}

// ─── JSON-RPC helpers ────────────────────────────────────────────────────────

interface RpcResultEntry {
  id: number;
  result?: unknown;
  error?: unknown;
}

function parseHexQuantity(value: unknown): number | null {
  if (typeof value !== 'string' || !value.startsWith('0x')) return null;
  const n = parseInt(value, 16);
  return Number.isFinite(n) ? n : null;
}

async function rpcPost(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

interface RawNodeData {
  blockNumber: number | null;
  peers: number | null;
  syncing: boolean;
  chainId: number | null;
  clientVersion: string | null;
}

function extractNodeData(entries: RpcResultEntry[]): RawNodeData | null {
  const byId = new Map<number, unknown>();
  for (const e of entries) {
    if (e && typeof e.id === 'number' && e.error == null && e.result !== undefined) {
      byId.set(e.id, e.result);
    }
  }
  // eth_chainId (id 4) is the minimum we need to consider the node "up".
  if (!byId.has(4) && !byId.has(1)) return null;

  const syncingRaw = byId.get(3);
  return {
    blockNumber: parseHexQuantity(byId.get(1)),
    peers: parseHexQuantity(byId.get(2)),
    syncing: syncingRaw === true || (syncingRaw != null && typeof syncingRaw === 'object'),
    chainId: parseHexQuantity(byId.get(4)),
    clientVersion: typeof byId.get(5) === 'string' ? (byId.get(5) as string) : null,
  };
}

async function queryNode(host: string, node: NodeDef): Promise<RawNodeData | null> {
  const url = `http://${host}:${node.port}`;
  const batch = RPC_METHODS.map((method, i) => ({
    jsonrpc: '2.0',
    id: i + 1,
    method,
    params: [],
  }));

  // One batched POST; fall back to individual calls for clients that reject batches.
  try {
    const data = await rpcPost(url, batch);
    if (Array.isArray(data)) {
      const parsed = extractNodeData(data as RpcResultEntry[]);
      if (parsed) return parsed;
    }
    // Non-array response or unusable batch — try individual calls below.
  } catch {
    // Batch request failed outright — try individual calls below.
  }

  try {
    const results = await Promise.allSettled(
      RPC_METHODS.map((method, i) =>
        rpcPost(url, { jsonrpc: '2.0', id: i + 1, method, params: [] })
      )
    );
    const entries: RpcResultEntry[] = results.map((r, i) =>
      r.status === 'fulfilled' &&
      r.value != null &&
      typeof r.value === 'object' &&
      !Array.isArray(r.value)
        ? (r.value as RpcResultEntry)
        : { id: i + 1, error: 'call failed' }
    );
    return extractNodeData(entries);
  } catch {
    return null;
  }
}

// ─── Status derivation (mirrors status.sh) ───────────────────────────────────

async function buildStatus(): Promise<StatusPayload> {
  const host = getHost();
  const nodes = getNodes();

  const settled = await Promise.allSettled(nodes.map(n => queryNode(host, n)));
  const raw: Array<RawNodeData | null> = settled.map(r =>
    r.status === 'fulfilled' ? r.value : null
  );

  // Local chainId = the chainId reported by the first sealer that answers.
  let localChainId: number | null = null;
  for (const [i, def] of nodes.entries()) {
    if (def.role === 'sealer' && raw[i]?.chainId != null) {
      localChainId = raw[i]!.chainId;
      break;
    }
  }

  const reports: NodeReport[] = nodes.map((def, i) => {
    const d = raw[i];
    if (!d || (d.blockNumber == null && d.chainId == null)) {
      return {
        ...def,
        blockNumber: null,
        peers: null,
        syncing: false,
        chainId: null,
        clientVersion: null,
        status: 'DOWN',
      };
    }

    let status: NodeStatus;
    if (localChainId != null && d.chainId != null && d.chainId !== localChainId) {
      status = 'WRONG_NET';
    } else if (d.syncing) {
      status = 'SYNCING';
    } else if (d.blockNumber != null && d.blockNumber > 0 && (d.peers == null || d.peers > 0)) {
      status = 'RUNNING';
    } else {
      // RPC answers but block 0 or 0 peers and not syncing.
      status = 'STUCK';
    }

    return {
      ...def,
      blockNumber: d.blockNumber,
      peers: d.peers,
      syncing: d.syncing,
      chainId: d.chainId,
      clientVersion: d.clientVersion,
      status,
    };
  });

  // Network tip = max block across nodes on the local chain.
  let tip: number | null = null;
  for (const r of reports) {
    if (r.status !== 'DOWN' && r.status !== 'WRONG_NET' && r.blockNumber != null) {
      if (tip == null || r.blockNumber > tip) tip = r.blockNumber;
    }
  }

  return { localChainId, tip, nodes: reports, timestamp: new Date().toISOString() };
}

// ─── Route handler ───────────────────────────────────────────────────────────

export async function GET() {
  try {
    const now = Date.now();
    if (cache && cache.expiresAt > now) {
      return NextResponse.json(cache.payload);
    }
    // Single-flight: concurrent requests share one probe round.
    if (!inflight) {
      inflight = buildStatus().finally(() => {
        inflight = null;
      });
    }
    const payload = await inflight;
    cache = { payload, expiresAt: Date.now() + CACHE_TTL_MS };
    return NextResponse.json(payload);
  } catch (error) {
    console.error('Error fetching localnet status:', error);
    return NextResponse.json({ error: 'Failed to fetch localnet status' }, { status: 500 });
  }
}
