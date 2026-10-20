// Shared types and constants for the /alerts page and its tab components.
// Extracted from app/alerts/page.tsx (see #992 — file-size policy) so each
// tab component can import just what it needs without re-declaring these.
import {
  Server,
  Clock,
  HardDrive,
  Wifi,
  Cpu,
  TrendingDown,
} from 'lucide-react';

export interface AlertRule {
  id: string;
  name: string;
  description?: string;
  nodeId?: string;
  nodeName?: string;
  conditionType: string;
  thresholdValue: number;
  durationMinutes: number;
  severity: 'critical' | 'warning' | 'info';
  isActive: boolean;
  channels: Array<{ id: string; name: string; channelType: string }>;
  /** #1172: per-rule runbook link; blank/absent = default for the condition type. */
  runbookUrl?: string | null;
  createdAt: string;
}

export interface AlertChannel {
  id: string;
  name: string;
  channelType: 'telegram' | 'email' | 'webhook';
  config: any;
  isActive: boolean;
  /** #1165 delivery health; absent until migration 245 is applied. */
  consecutiveFailures?: number;
  lastError?: string | null;
  pausedAt?: string | null;
}

export interface AlertHistory {
  id: number;
  ruleId?: string;
  nodeId?: string;
  nodeName?: string;
  channelId?: string;
  channelName?: string;
  channelType?: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message?: string;
  status: 'firing' | 'acknowledged' | 'resolved';
  firedAt: string;
}

export interface ActiveAlert {
  id: number;
  rule_id?: number;
  node_id?: string;
  node_name?: string;
  rule_name?: string;
  rule_type?: string;
  severity: 'critical' | 'warning';
  title: string;
  message?: string;
  status: 'active' | 'acknowledged' | 'resolved';
  triggered_at: string;
  acknowledged_at?: string;
  resolved_at?: string;
}

// #505 — contract event watch (snake_case mirrors the /api/v1/watches rows)
export interface ContractWatch {
  id: number;
  address: string;
  topic0: string;
  event_signature: string | null;
  label: string;
  chain_id: number;
  severity: 'critical' | 'warning' | 'info';
  is_active: boolean;
  last_checked_block: number | null;
  last_match_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

// #727 — durable webhook delivery log row (/api/v1/alerts/webhooks/deliveries)
export interface WebhookDelivery {
  id: string;
  channelId: string | null;
  channelName: string | null;
  urlHost: string;
  signed: boolean;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastAttemptAt: string | null;
  responseStatus: number | null;
  error: string | null;
  durationMs: number | null;
  createdAt: string;
  deliveredAt: string | null;
}

export const CONDITION_TYPES = [
  { value: 'node_offline', label: 'Node Offline', icon: <Server className="w-4 h-4" />, unit: 'min', unitLabel: 'minutes', description: 'Alert fires when the node has not sent a heartbeat for this many minutes.' },
  { value: 'sync_behind', label: 'Sync Behind', icon: <Clock className="w-4 h-4" />, unit: 'blocks', unitLabel: 'blocks', description: 'Alert fires when the node is more than this many blocks behind the network head.' },
  { value: 'disk_usage', label: 'Disk Usage', icon: <HardDrive className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when disk usage exceeds this percentage (0–100).' },
  { value: 'peer_count', label: 'Low Peer Count', icon: <Wifi className="w-4 h-4" />, unit: 'peers', unitLabel: 'peers', description: 'Alert fires when the node has fewer than this many connected peers.' },
  { value: 'cpu_usage', label: 'CPU Usage', icon: <Cpu className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when CPU usage exceeds this percentage (0–100).' },
  { value: 'memory_usage', label: 'Memory Usage', icon: <Server className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when memory usage exceeds this percentage (0–100).' },
  { value: 'stall_risk', label: 'Predicted Stall', icon: <TrendingDown className="w-4 h-4" />, unit: 'min', unitLabel: 'minutes', description: 'Alert fires when the stall predictor estimates a node will stall within this many minutes (predictive, needs ENABLE_STALL_PREDICTOR).' },
];

export const SEVERITY_COLORS = {
  critical: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
  warning: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
  info: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
};

export const SEVERITY_DOT_COLOR: Record<string, string> = {
  critical: 'bg-[var(--critical)]',
  warning: 'bg-[var(--warning)]',
  info: 'bg-[var(--accent-blue)]',
};
