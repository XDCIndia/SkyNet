import type {
  StatsBlocksPayload,
  StatsNetworkSummary,
  StatsNode,
} from './hooks/useWebSocket';

export type ObservatoryStatus =
  | 'healthy'
  | 'attention'
  | 'syncing'
  | 'behind'
  | 'offline'
  | 'unmeasured'
  | 'ahead';

export interface ObservatoryRules {
  lag: number;
  latency: number;
  offline: boolean;
}

export const DEFAULT_OBSERVATORY_RULES: Readonly<ObservatoryRules> = {
  lag: 20,
  latency: 500,
  offline: true,
};

export const FRAME_FRESHNESS_MS = 45_000;
export const NODE_FRESHNESS_MS = 5 * 60_000;
export const CHAIN_FRESHNESS_MS = 60 * 60_000;
export const MAX_OBSERVATIONS_PER_NODE = 90;
export const MAX_HISTORY_NODES = 2_000;

/** All clocks are epoch milliseconds. pausedAt freezes the displayed snapshot. */
export interface ObservatoryContext {
  now: number;
  lastFrameAt: number | null;
  pausedAt?: number | null;
  networks: StatsNetworkSummary[];
  blocks: StatsBlocksPayload | null;
  rules: ObservatoryRules;
}

export interface NodeObservation {
  at: number;
  head: number | null;
  peers: number | null;
  rpc: number | null;
}

export interface ObservatoryChainReference {
  number: number;
  timestamp: number;
}

/** Freeze evidence at the held snapshot's clock, rather than reopen time. */
export function captureContext(context: ObservatoryContext): ObservatoryContext {
  const capturedAt = context.pausedAt ?? context.now;
  return { ...context, now: capturedAt, pausedAt: capturedAt, rules: { ...context.rules } };
}

/** Clone only observations that can belong to the displayed node frame. */
export function captureObservations(
  observations: readonly NodeObservation[],
  lastFrameAt: number | null,
): NodeObservation[] {
  if (lastFrameAt == null || !Number.isFinite(lastFrameAt)) return [];
  return observations.filter(observation => observation.at <= lastFrameAt)
    .map(observation => ({ ...observation }));
}

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function head(value: number | null | undefined): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= 0;
}

function clock(context: ObservatoryContext): number {
  return finite(context.pausedAt) ? context.pausedAt : context.now;
}

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isFrameFresh(context: ObservatoryContext): boolean {
  const now = clock(context);
  if (!finite(now) || !finite(context.lastFrameAt)) return false;
  const age = now - context.lastFrameAt;
  return age >= -30_000 && age < FRAME_FRESHNESS_MS;
}

/**
 * A node is compared only with a fresh reference from its own chain. Do not
 * pair one height with a timestamp belonging to a different block/frame.
 */
export function chainReference(
  chainId: number | null,
  context: ObservatoryContext,
): ObservatoryChainReference | null {
  if (chainId == null || !Number.isSafeInteger(chainId) || chainId <= 0) return null;
  if (!isFrameFresh(context)) return null;
  const summary = context.networks.find(network => network.chainId === chainId);
  if (summary?.blocksFresh === false) return null;

  const best = context.blocks?.best?.[String(chainId)];
  const bestNumber = best?.number;
  const number = head(bestNumber) ? bestNumber : summary?.bestBlock;
  if (!head(number)) return null;
  const matchingRecent = context.blocks?.recent?.[String(chainId)]?.find(block => block.number === number);
  const observedAt = (bestNumber === number ? timestamp(best?.ts) : null)
    ?? timestamp(matchingRecent?.blockTs);
  if (observedAt == null) return null;
  const age = clock(context) - observedAt;
  if (age < -30_000 || age >= CHAIN_FRESHNESS_MS) return null;
  return { number, timestamp: observedAt };
}

/** Positive is behind; negative is ahead of the observed chain reference. */
export function signedLagForNode(node: StatsNode, context: ObservatoryContext): number | null {
  if (!head(node.blockNumber)) return null;
  const reference = chainReference(node.chainId, context);
  return reference == null ? null : reference.number - node.blockNumber;
}

export function statusForNode(node: StatsNode, context: ObservatoryContext): ObservatoryStatus {
  if (!isFrameFresh(context)) return 'unmeasured';
  if (!node.active) return 'offline';
  const lastSeen = timestamp(node.lastSeen);
  if (lastSeen != null && lastSeen - clock(context) > 30_000) return 'unmeasured';
  if (lastSeen != null && clock(context) - lastSeen >= NODE_FRESHNESS_MS) return 'offline';
  const lag = signedLagForNode(node, context);
  if (lag == null) return 'unmeasured';
  if (lag < 0) return 'ahead';
  if (node.syncing) return 'syncing';
  const lagThreshold = finite(context.rules.lag) && context.rules.lag >= 1
    ? context.rules.lag : DEFAULT_OBSERVATORY_RULES.lag;
  const latencyThreshold = finite(context.rules.latency) && context.rules.latency >= 1
    ? context.rules.latency : DEFAULT_OBSERVATORY_RULES.latency;
  if (lag > lagThreshold || (finite(node.latencyMs) && node.latencyMs > latencyThreshold)) {
    return 'attention';
  }
  return lag <= 1 ? 'healthy' : 'behind';
}

export function needsAttention(status: ObservatoryStatus, rules: ObservatoryRules): boolean {
  return status === 'attention' || (status === 'offline' && rules.offline);
}

export function observationKey(node: Pick<StatsNode, 'chainId' | 'name'>): string {
  return `${node.chainId}:${node.name}`;
}

/** Mutates a useRef-owned map; each entry represents an actual received frame. */
export function appendObservation(
  history: Map<string, NodeObservation[]>,
  nodes: readonly StatsNode[],
  at: number,
): Map<string, NodeObservation[]> {
  if (!Number.isFinite(at)) return history;
  for (const node of nodes) {
    const key = observationKey(node);
    const observations = history.get(key) ?? [];
    // Ignore replayed/out-of-order delivery clocks rather than fabricating time.
    const previous = observations[observations.length - 1];
    if (previous != null && at <= previous.at) continue;
    observations.push({
      at,
      head: head(node.blockNumber) ? node.blockNumber : null,
      peers: finite(node.peers) && node.peers >= 0 ? node.peers : null,
      rpc: finite(node.latencyMs) && node.latencyMs >= 0 ? node.latencyMs : null,
    });
    if (observations.length > MAX_OBSERVATIONS_PER_NODE) {
      observations.splice(0, observations.length - MAX_OBSERVATIONS_PER_NODE);
    }
    // Touch insertion order so the cap evicts the least recently observed key.
    history.delete(key);
    history.set(key, observations);
  }
  while (history.size > MAX_HISTORY_NODES) {
    const oldest = history.keys().next().value as string | undefined;
    if (oldest == null) break;
    history.delete(oldest);
  }
  return history;
}

export interface ObservatoryChartWindow {
  labels: number[];
  values: Array<number | null>;
}

/**
 * Public blockTime values are milliseconds; this is the sole display-unit
 * conversion. Align unequal series at their newest end and retain null gaps.
 */
export function chartWindow(
  blocks: StatsBlocksPayload | null,
  chainId: number,
  metric: 'blockTime' | 'txCount',
  limit = 50,
): ObservatoryChartWindow {
  const series = blocks?.charts?.[String(chainId)];
  if (!series) return { labels: [], values: [] };
  const count = Number.isFinite(limit) ? Math.max(0, Math.min(500, Math.floor(limit))) : 50;
  const labels: number[] = [];
  const values: Array<number | null> = [];
  const raw = series[metric];
  const offset = series.labels.length - raw.length;
  for (let index = Math.max(0, series.labels.length - count); index < series.labels.length; index++) {
    const label = series.labels[index];
    if (!head(label)) continue;
    const value = raw[index - offset];
    labels.push(label);
    values.push(finite(value) && value >= 0 ? (metric === 'blockTime' ? value / 1_000 : value) : null);
  }
  return { labels, values };
}

export function parseNetworkScope(raw: string | null | undefined): number | 'all' {
  if (raw == null || !/^\d+$/.test(raw.trim())) return 'all';
  const chainId = Number(raw.trim());
  return Number.isSafeInteger(chainId) && chainId > 0 ? chainId : 'all';
}

export function median(values: readonly (number | null | undefined)[]): number | null {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  const right = sorted[middle];
  if (right == null) return null;
  if (sorted.length % 2) return right;
  const left = sorted[middle - 1];
  return left == null ? right : (left + right) / 2;
}
