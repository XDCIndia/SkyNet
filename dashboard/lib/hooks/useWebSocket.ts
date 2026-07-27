'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { getAdminToken } from '@/lib/admin-token';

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
}

export interface StatsNode {
  name: string;
  chainId: number | null;
  network: string | null;
  ip: string | null;
  coinbase: string | null;
  clientType: string | null;
  clientVersion: string | null;
  blockNumber: number | null;
  blockHash: string | null;
  peers: number | null;
  pending: number | null;
  gasPrice: number | null;
  latencyMs: number | null;
  active: boolean;
  syncing: boolean;
  mining: boolean;
  uptimePercent: number | null;
  propagationMs: number | null;
  lastCommitted: { number: number | null; round: number | null; hash: string | null } | null;
  lat: number | null;
  lng: number | null;
  country: string | null;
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
        console.log('[WebSocket] Connected');
        setConnected(true);
        setError(null);
        reconnectAttempts.current = 0;
        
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
            // 'consensus' (#427 war room) is an operator channel, so it rides
            // the authenticated subscribe alongside the other private ones.
            channels: ['metrics', 'incidents', 'peers', 'health', 'nodes', 'blocks', 'consensus'],
            chainId,
          }));
        } else {
          socket.send(JSON.stringify({
            type: 'subscribe',
            channels: ['nodes', 'blocks'],
            chainId,
          }));
        }
      };

      socket.onmessage = (event) => {
        try {
          const message: WebSocketMessage = JSON.parse(event.data);
          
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
            case 'consensus':
              setConsensus(message.data as ConsensusWsData);
              break;
            case 'error':
              console.error('[WebSocket] Server error:', message.data);
              setError(message.data as string);
              break;
          }
        } catch (err) {
          console.error('[WebSocket] Failed to parse message:', err);
        }
      };

      socket.onerror = (err) => {
        console.error('[WebSocket] Error:', err);
        setError('WebSocket error');
      };

      socket.onclose = () => {
        console.log('[WebSocket] Disconnected');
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
        console.log(`[WebSocket] Reconnecting in ${delay}ms (attempt ${reconnectAttempts.current})`);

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
    } catch (err) {
      console.error('[WebSocket] Failed to create connection:', err);
      setError('Failed to create WebSocket connection');
    }
  }, []);

  const send = useCallback((message: Record<string, unknown>) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(message));
    } else {
      console.warn('[WebSocket] Cannot send, not connected');
    }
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
