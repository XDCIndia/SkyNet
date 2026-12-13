'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { getAdminToken } from '@/lib/admin-token';
import { publishConnection } from '@/lib/connection-state';

interface WebSocketMessage {
  type:
    | 'metrics'
    | 'incidents'
    | 'peers'
    | 'health'
    | 'nodes'
    | 'blocks'
    | 'consensus'
    | 'error'
    | 'ack'
    | 'auth_required'
    | 'auth_success';
  data: unknown;
  timestamp: string;
}

export interface StatsNetworkSummary {
  chainId: number;
  name: string | null;
  nodeCount: number;
  active: number;
  syncing: number;
  bestBlock: number | null;
  avgBlockTime: number | null;
  avgPropagationMs: number | null;
  /** #523: false when the chain has produced no guarded fresh block in 1h —
   *  reported heights may be stale (e.g. a years-behind reporter). */
  blocksFresh?: boolean;
  // #913 closeout: this summary briefly also carried `bestBlockHash`/
  // `topMiners` (v_stats_network.best_block_hash/top_miners, #913 phase 1).
  // Nothing ever read either field on THIS (nodes-channel) summary — the
  // `topMiners` StatsCharts renders comes from the separately-built `blocks`
  // channel (see StatsPageContent.tsx's `blocks?.topMiners`), and no
  // consumer of a nodes-channel block hash exists (#869's `networkConsistency`
  // compares `node.network` to the registry, never a hash). Removed rather
  // than wired, per the #913 closeout: two independently-built copies of
  // "top miners" is a divergence waiting to happen. See lib/stats-payload.ts
  // for the removal's full reasoning before re-adding either field.
}

/** Head-block details of a node's current block (null = not reported for this chain). */
export interface StatsHeadBlock {
  proposer: string | null;
  txCount: number | null;
  blobCount: number | null;
  gasUsed: number | null;
  gasLimit: number | null;
  sizeBytes: number | null;
  /** Printable-ASCII decode of the block's extraData (builder / client tag). */
  builder: string | null;
  /** ISO block timestamp. */
  blockTime: string | null;
  /** Set when some fields come from the newest indexed block, not the exact head. */
  fromBlock?: { number: number; head: number; fields: Array<'proposer' | 'blobs' | 'size' | 'builder'> } | null;
}

export interface StatsNode {
  name: string;
  chainId: number | null;
  /** Optional so pre-existing fixtures keep compiling. */
  headBlock?: StatsHeadBlock;
  network: string | null;
  ip: string | null;
  coinbase: string | null;
  clientType: string | null;
  clientVersion: string | null;
  blockNumber: number | null;
  blockHash: string | null;
  peers: number | null;
  pending: number | null;
  /** #1207: txpool queued (v_stats_nodes.tx_pool_queued); null = not reported. Optional for pre-#1207 fixtures. */
  queued?: number | null;
  /** #1207: ISO time of this node's last report (v_stats_nodes.last_seen). */
  lastSeen?: string | null;
  gasPrice: number | null;
  latencyMs: number | null;
  active: boolean;
  syncing: boolean;
  /**
   * #912: whether this node is currently sealing/mining a block. NULLABLE —
   * skynet.v_stats_nodes.mining is a plain nullable boolean column, and
   * roughly a third of the fresh fleet reports no value for it at all
   * (measured: 25 of 68). Before this fix, `buildNodesMessageData` coerced
   * that NULL to `false` with `Boolean(row.mining)`, so "we don't know"
   * silently became "definitely not sealing" — rendered live as a confident
   * "Follower" badge. `null` here MUST be treated as unmeasured (see
   * lib/stats-row.ts sealingStatus()), never as `false`.
   */
  mining: boolean | null;
  uptimePercent: number | null;
  propagationMs: number | null;
  lastCommitted: { number: number | null; round: number | null; hash: string | null } | null;
  lat: number | null;
  lng: number | null;
  country: string | null;
  /**
   * True when this node has a skynet.api_keys row — i.e. it is agent-managed,
   * not an ethstats-discovered peer. Refs #852/#837/#814: the ethstats
   * protocol has no disk/IOPS/peer-detail fields, so those are structurally
   * N/A (not merely missing) whenever this is false or absent. See
   * lib/node-source.ts. Optional (rather than defaulted to false at this
   * type) so existing fixtures/snapshots that predate this field keep
   * compiling; callers should treat a missing value as "not known to be
   * managed" (i.e. render as a peer) via `Boolean(node.hasApiKey)`.
   */
  hasApiKey?: boolean;
  /** XDC GP5 ≥ v1.17.9: sync mode ("full"|"snap"|"fast"|"minimal"); null when not reported by older clients. */
  syncMode?: string | null;
  /** XDC GP5 ≥ v1.17.9: gc mode ("full"|"archive"); null when not reported. */
  gcMode?: string | null;
  /** SkyNet-measured datadir size in bytes (services/chaindata-collector); null until measured. */
  datadirBytes?: number | null;
  datadirMeasuredAt?: string | null;
  /** Node self-reported chaindata size (heartbeat) and when it last reported. */
  dbChaindataSize?: number | null;
  lastHeartbeat?: string | null;
  /** Sync progress for a syncing node (nethermind reports a null head while syncing). */
  syncPercent?: number | null;
  syncTargetBlock?: number | null;
  /** XDC GP5 ≥ v1.17.9: state scheme ("hash"|"path"); null when not reported. */
  stateScheme?: string | null;
  /**
   * Other ethstats names this same node (same chain + coinbase) has reported
   * under and that were folded into this row — see lib/stats-dedupe.ts.
   * Absent when nothing was folded.
   */
  aliases?: string[];
}

export interface StatsNodesPayload {
  network: StatsNetworkSummary[];
  nodes: StatsNode[];
}

export interface StatsChartSeries {
  blockTime: Array<number | null>;
  difficulty: Array<string | number | null>;
  txCount: Array<number | null>;
  gasUsed: Array<number | null>;
  labels: Array<number>;
}

export interface StatsTopMiner {
  miner: string;
  blocks: number;
}

export interface StatsPropagationBucket {
  bucketMs: number;
  count: number;
}

export interface StatsBestBlock {
  number: number;
  hash: string | null;
  ts: string | null;
}

/** RT-UI-1: one entry of the per-chain recent-blocks ticker (newest first). */
export interface StatsRecentBlock {
  number: number;
  hash: string | null;
  miner: string | null;
  txCount: number | null;
  gasUsed: number | null;
  blockTs: string | null;
  firstSeenAt: string | null;
}

export interface StatsBlocksPayload {
  charts: Record<string, StatsChartSeries>;
  topMiners: Record<string, StatsTopMiner[]>;
  propagationHistogram: Record<string, StatsPropagationBucket[]>;
  best: Record<string, StatsBestBlock>;
  recent: Record<string, StatsRecentBlock[]>;
}

export interface ConsensusWsData {
  blockNumber: number | null;
  epoch: number | null;
  blocksInEpoch: number | null;
  qcValid: boolean | null;
  qcSignatures: number | null;
  voteParticipationPercent: number | null;
  gapBlockDetected: boolean;
}

interface UseWebSocketReturn {
  metrics: unknown | null;
  incidents: unknown | null;
  peers: unknown | null;
  health: unknown | null;
  nodes: StatsNodesPayload | null;
  blocks: StatsBlocksPayload | null;
  /** RT-UI-2: Date.now() of the most recent `nodes` channel arrival (null until
   *  the first WS push — the SSR snapshot does not count as a live push). */
  lastNodesAt: number | null;
  consensus: ConsensusWsData | null;
  connected: boolean;
  error: string | null;
  send: (message: Record<string, unknown>) => void;
  /**
   * Subscribe to channels, optionally narrowing the nodes/blocks feed to one
   * chain (RT-SERVER-2). `chainId` undefined leaves the server-side filter
   * untouched; `null` clears it (full multi-chain feed). The filter persists
   * across reconnects — the onopen subscribe re-applies it.
   */
  subscribe: (channels: string[], chainId?: number | null) => void;
}

// NEXT_PUBLIC_WS_URL wins when set; otherwise derive from the page origin at
// runtime so one build works on any domain (nginx proxies /ws → ws-server).
function resolveWsUrl(): string {
  if (process.env.NEXT_PUBLIC_WS_URL) return process.env.NEXT_PUBLIC_WS_URL;
  if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  return 'ws://localhost:3006';
}
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;

export function useWebSocket(initialNodes: StatsNodesPayload | null = null): UseWebSocketReturn {
  const ws = useRef<WebSocket | null>(null);
  const reconnectAttempts = useRef(0);
  const reconnectTimeout = useRef<NodeJS.Timeout | null>(null);
  // Set by the effect cleanup on unmount so async socket handlers stop
  // scheduling reconnects for a dead component.
  const cancelled = useRef(false);
  // RT-SERVER-2: desired per-chain filter, kept in a ref so the onopen
  // subscribe (initial connect and every reconnect) re-applies it even when
  // subscribe() was called while the socket was still connecting.
  const chainFilterRef = useRef<number | null>(null);
  
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<unknown | null>(null);
  const [incidents, setIncidents] = useState<unknown | null>(null);
  const [peers, setPeers] = useState<unknown | null>(null);
  const [health, setHealth] = useState<unknown | null>(null);
  // Seeded from the SSR snapshot (app/stats/page.tsx) when present — the
  // first WS broadcast replaces it. Other channels stay WS-only.
  const [nodes, setNodes] = useState<StatsNodesPayload | null>(initialNodes);
  const [blocks, setBlocks] = useState<StatsBlocksPayload | null>(null);
  const [lastNodesAt, setLastNodesAt] = useState<number | null>(null);
  const [consensus, setConsensus] = useState<ConsensusWsData | null>(null);

  const connect = useCallback(() => {
    if (cancelled.current) return;
    if (
      ws.current?.readyState === WebSocket.OPEN ||
      ws.current?.readyState === WebSocket.CONNECTING
    ) {
      return;
    }

    try {
      const socket = new WebSocket(resolveWsUrl());
      ws.current = socket;

      socket.onopen = () => {
        setConnected(true);
        setError(null);
        reconnectAttempts.current = 0;
        publishConnection({ connected: true, reconnectAttempt: 0 });
        
        // #486 — private ops channels (metrics/incidents/peers/health) now
        // require server-side auth. Anonymous dashboards get the public stats
        // channels; operators with an admin token get everything.
        // RT-SERVER-2: re-apply the desired per-chain filter on every
        // (re)connect — the server keeps it per socket, so a fresh socket
        // starts unfiltered.
        const chainId = chainFilterRef.current;
        const token = getAdminToken();
        if (token) {
          socket.send(JSON.stringify({ type: 'auth', token }));
          socket.send(JSON.stringify({
            type: 'subscribe',
            channels: ['metrics', 'incidents', 'peers', 'health', 'nodes', 'blocks', 'consensus'],
            chainId,
          }));
        } else {
          socket.send(JSON.stringify({
            type: 'subscribe',
            // #824: 'consensus' (#427 war room) is a public channel — the
            // war room's HTTP route is already unauthenticated, so anonymous
            // sockets must get live frames too, not just nodes/blocks.
            channels: ['nodes', 'blocks', 'consensus'],
            chainId,
          }));
        }
      };

      socket.onmessage = (event) => {
        try {
          const message: WebSocketMessage = JSON.parse(event.data);
          publishConnection({ lastMessageAt: Date.now() });
          
          switch (message.type) {
            case 'metrics':
              setMetrics(message.data);
              break;
            case 'incidents':
              setIncidents(message.data);
              break;
            case 'peers':
              setPeers(message.data);
              break;
            case 'health':
              setHealth(message.data);
              break;
            case 'nodes':
              setNodes(message.data as StatsNodesPayload);
              setLastNodesAt(Date.now());
              break;
            case 'blocks':
              setBlocks(message.data as StatsBlocksPayload);
              break;
            case 'consensus':
              setConsensus(message.data as ConsensusWsData);
              break;
            case 'error':
              setError(message.data as string);
              break;
          }
        } catch {
          // Malformed messages are ignored; the error state is left untouched
          // so transient parse issues do not spam the UI.
        }
      };

      socket.onerror = () => {
        setError('WebSocket error');
      };

      socket.onclose = () => {
        setConnected(false);
        ws.current = null;

        // Component unmounted (or effect re-ran) — do not reconnect.
        if (cancelled.current) return;

        // Attempt reconnection with exponential backoff + ±25% jitter so
        // many clients don't reconnect in lockstep after a server restart.
        const base = Math.min(
          RECONNECT_BASE_DELAY * Math.pow(2, reconnectAttempts.current),
          RECONNECT_MAX_DELAY
        );
        const delay = Math.round(base * (0.75 + Math.random() * 0.5));

        reconnectAttempts.current++;
        publishConnection({ connected: false, reconnectAttempt: reconnectAttempts.current });

        // Surface a visible error once reconnection has failed repeatedly —
        // without this the UI shows "Connecting…" forever with no failure
        // signal. The first transient close (e.g. server restart) stays silent.
        if (reconnectAttempts.current >= 2) {
          setError('Connection to the live feed was lost');
        }

        reconnectTimeout.current = setTimeout(() => {
          connect();
        }, delay);
      };
    } catch {
      setError('Failed to create WebSocket connection');
    }
  }, []);

  const send = useCallback((message: Record<string, unknown>) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(message));
    }
    // Silently drop messages sent while disconnected; callers can check
    // `connected` or `error` if they need to surface this.
  }, []);

  const subscribe = useCallback((channels: string[], chainId?: number | null) => {
    // RT-SERVER-2: remember the filter so the onopen subscribe re-applies it
    // if the socket is still connecting (or drops and reconnects) — send()
    // alone would silently no-op while not OPEN.
    if (chainId !== undefined) chainFilterRef.current = chainId;
    send({
      type: 'subscribe',
      channels,
      ...(chainId !== undefined ? { chainId } : {}),
    });
  }, [send]);

  useEffect(() => {
    cancelled.current = false;
    connect();

    return () => {
      cancelled.current = true;
      publishConnection(null);
      if (reconnectTimeout.current) {
        clearTimeout(reconnectTimeout.current);
        reconnectTimeout.current = null;
      }
      if (ws.current) {
        // Detach handlers before close() so the async onclose can't schedule
        // a ghost reconnect after unmount.
        ws.current.onopen = null;
        ws.current.onmessage = null;
        ws.current.onerror = null;
        ws.current.onclose = null;
        ws.current.close();
        ws.current = null;
      }
    };
  }, [connect]);

  return {
    metrics,
    incidents,
    peers,
    health,
    nodes,
    blocks,
    lastNodesAt,
    consensus,
    connected,
    error,
    send,
    subscribe,
  };
}
