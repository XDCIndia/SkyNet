// Types for node detail components

export interface NodeDetail {
  id: string;
  name: string;
  host: string;
  role: 'masternode' | 'fullnode' | 'archive' | 'rpc';
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  location: {
    city: string;
    country: string;
    lat: number;
    lng: number;
  } | null;
  tags: string[];
  ipv4?: string;
  ipv6?: string;
  os_info?: {
    type?: string;
    release?: string;
    arch?: string;
    kernel?: string;
  };
  client_type?: string;
  client_version?: string;
  node_type?: string;
  sync_mode?: string;
  security_score?: number;
  security_issues?: string;
  docker_image?: string;
  startup_params?: string;
  state_scheme?: string;
  /**
   * Refs #852/#837/#814: true iff this node has a skynet.api_keys row —
   * agent-managed, not an ethstats-discovered peer. Host-resource metrics
   * (CPU/memory/disk/IOPS) and peer detail are structurally unavailable
   * (not merely missing) when this is false. See lib/node-source.ts.
   */
  hasApiKey?: boolean;
}

export interface NodeStatus {
  blockHeight: number;
  networkHeight: number;
  isSyncing: boolean;
  syncPercent: number;
  peerCount: number;
  activePeers: number;
  txPoolPending: number;
  txPoolQueued: number;
  gasPrice: string;
  clientVersion: string;
  clientType?: string;
  nodeType?: string;
  syncMode?: string;
  coinbase: string;
  chainId?: string;
  uptime?: number;
  highestBlock?: number;
  syncInfo?: {
    /** smoothed recent blocks/sec; null when there isn't enough history yet */
    blocksPerSec?: number | null;
    /** seconds to chain tip at the current rate; null when the rate is
     *  zero/stalled, the node is already synced, or the ETA isn't sane */
    etaSeconds?: number | null;
  };
  system: {
    cpuPercent: number;
    memoryPercent: number;
    diskPercent: number;
    diskUsedGb: number;
    diskTotalGb: number;
  } | null;
  storage?: {
    chainDataSize?: number;
    databaseSize?: number;
    storageType?: string;
    storageModel?: string;
    iopsEstimate?: number;
    mountPoint?: string;
    mountPercent?: number;
    diskUsedGb?: number;
    diskTotalGb?: number;
    chainBreakdown?: {
      headers?: number;
      bodies?: number;
      state?: number;
      freezer?: number;
      receipts?: number;
    };
  };
  dbEngine?: string | null;
  os?: {
    type?: string;
    release?: string;
    arch?: string;
    kernel?: string;
  };
  ipv4?: string;
  ipv6?: string;
  rpcLatencyMs: number;
  /** #1149: node clock minus server time in ms; null = unmeasured */
  clockOffsetMs?: number | null;
  lastSeen: string;
  database?: {
    engine?: string;
    totalSize?: number;
    chaindata?: number;
    ancient?: number;
  };
  security?: {
    score?: number;
    issues?: string;
  };
  sentries?: SentryInfo[];
  dockerImage?: string;
  consensus?: {
    epoch?: number;
    epochProgress?: number;
    v2Active?: boolean;
    round?: number;
    chainId?: number;
  } | null;
  healthScore?: number;
}

export interface SentryInfo {
  port: number;
  protocol: string;
  peers: number;
}

export interface Peer {
  id: string;
  enode: string;
  name: string;
  ip: string;
  port: number;
  clientVersion: string;
  protocols: string[];
  direction: 'inbound' | 'outbound';
  country: string;
  city: string;
}

export interface MetricHistory {
  timestamp: string;
  block_height: number;
  peer_count: number;
  cpu_percent: number;
  memory_percent: number;
  disk_percent: number;
  sync_percent: number;
  rpc_latency_ms?: number;
  chain_data_size?: number;
  database_size?: number;
  // #699: host I/O & bandwidth rates reported by the gopsutil-based agent
  disk_read_bps?: number;
  disk_write_bps?: number;
  disk_iops?: number;
  net_rx_bps?: number;
  net_tx_bps?: number;
  sentries?: SentryInfo[];
}

export interface Incident {
  id: number;
  node_id: string;
  node_name: string;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  description: string;
  status: 'active' | 'acknowledged' | 'resolved';
  detected_at: string;
  resolved_at: string | null;
  auto_detected: boolean;
}

// Consensus data for masternode nodes
export interface ConsensusData {
  epoch: number;
  epochProgress: number;
  masternodeStatus: 'Active' | 'Inactive' | 'Slashed' | 'Not Configured';
  coinbase?: string;
  blockTime?: number;
  signingRate: number;
  stakeAmount: number;
  totalRewards: number;
  penalties: number;
}

// TxPool data
export interface TxPoolData {
  pending: number;
  queued: number;
  slots: number;
  valid: number;
  invalid: number;
  underpriced: number;
  isSyncing?: boolean;
  available?: boolean;
}
