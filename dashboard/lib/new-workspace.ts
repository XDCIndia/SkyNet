import type { StatsNode, StatsNetworkSummary, StatsNodesPayload } from '@/lib/hooks/useWebSocket';

export type NewFilter = 'all' | 'review' | 'syncing' | 'unmeasured';
export type NewTab = 'evidence' | 'runbook' | 'verify';
export interface NewQuery {
  net: number | 'all';
  q: string;
  filter: NewFilter;
  tab: NewTab;
}

type QueryInput = URLSearchParams | string | Record<string, string | string[] | undefined>;
const FILTERS: readonly string[] = ['all', 'review', 'syncing', 'unmeasured'];
const TABS: readonly string[] = ['evidence', 'runbook', 'verify'];

/** Match a complete namespace segment; /newer remains the existing experience. */
export function isNewPath(pathname: string): boolean {
  return pathname === '/new' || pathname.startsWith('/new/');
}

/** Reject invalid or unsafe chain IDs rather than selecting an unrelated chain. */
export function parseNewQuery(input: QueryInput): NewQuery {
  const get = (name: string): string | undefined => {
    if (typeof input === 'string') return new URLSearchParams(input).get(name) ?? undefined;
    if (input instanceof URLSearchParams) return input.get(name) ?? undefined;
    const value = input[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const rawNet = get('net')?.trim() ?? '';
  const number = /^\d+$/.test(rawNet) ? Number(rawNet) : NaN;
  const filter = get('filter') ?? 'all';
  const tab = get('tab') ?? 'evidence';
  return {
    net: Number.isSafeInteger(number) && number > 0 ? number : 'all',
    // Keep spaces while a controlled search input writes each key to the URL.
    q: (get('q') ?? '').slice(0, 160),
    filter: FILTERS.includes(filter) ? filter as NewFilter : 'all',
    tab: TABS.includes(tab) ? tab as NewTab : 'evidence',
  };
}

/** Build only new-workspace URLs. Existing-tool links must be explicit elsewhere. */
export function newHref(path: string, query: Partial<NewQuery> = {}): string {
  if (path.includes('?') || path.includes('#') || path.startsWith('//') || /^[a-z]+:/i.test(path)) {
    throw new Error('newHref needs a workspace pathname, not an external URL or query');
  }
  if (path.includes('\\') || path.split('/').some(segment => {
    try { return ['.', '..'].includes(decodeURIComponent(segment)); }
    catch { return true; }
  })) throw new Error('newHref does not accept path traversal');
  const destination = isNewPath(path) ? path : `/new${path === '/' || path === '' ? '' : `/${path.replace(/^\/+/, '')}`}`;
  const normalized = parseNewQuery({
    net: String(query.net ?? 'all'), q: query.q,
    filter: query.filter, tab: query.tab,
  });
  const params = new URLSearchParams();
  if (normalized.net !== 'all') params.set('net', String(normalized.net));
  if (normalized.q) params.set('q', normalized.q);
  if (normalized.filter !== 'all') params.set('filter', normalized.filter);
  if (normalized.tab !== 'evidence') params.set('tab', normalized.tab);
  const search = params.toString();
  return `${destination}${search ? `?${search}` : ''}`;
}

/** Name alone is not unique across chains. Keep the pair in one URL segment. */
export function nodeKey(node: Pick<StatsNode, 'chainId' | 'name'>): string {
  return encodeURIComponent(JSON.stringify([node.chainId, node.name]));
}

export function findNode(nodes: readonly StatsNode[], key: string): StatsNode | undefined {
  let pair: unknown;
  try {
    // Next params are already decoded; links still carry the encoded form.
    pair = JSON.parse(key.startsWith('[') ? key : decodeURIComponent(key));
  } catch { return undefined; }
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== 'string') return undefined;
  const chain: unknown = pair[0];
  const name: string = pair[1];
  if (chain !== null && (typeof chain !== 'number' || !Number.isSafeInteger(chain) || chain <= 0)) return undefined;
  return nodes.find(node => node.chainId === chain && node.name === name);
}

function measuredNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Missing values stay distinct from valid zero and boolean false measurements. */
export function missingNodeFields(node: StatsNode): string[] {
  const missing: string[] = [];
  if (!measuredNumber(node.blockNumber)) missing.push('Block height');
  if (!measuredNumber(node.peers)) missing.push('Peer count');
  if (typeof node.mining !== 'boolean') missing.push('Sealing state');
  if (!measuredNumber(node.latencyMs)) missing.push('Latency');
  if (!node.lastSeen || !Number.isFinite(Date.parse(node.lastSeen))) missing.push('Last report time');
  return missing;
}

/** Evidence-based review signals, not a new health score or protocol verdict. */
export function nodeReviewReasons(node: StatsNode, summaries: readonly StatsNetworkSummary[]): string[] {
  const reasons: string[] = [];
  if (!node.active) reasons.push('No recent report');
  if (node.syncing) reasons.push('Sync in progress');
  const summary = summaries.find(item => item.chainId === node.chainId);
  // An absent freshness flag is not proof that a historical head is current.
  if (node.active && summary?.blocksFresh === true && measuredNumber(summary.bestBlock)
    && Number.isInteger(summary.bestBlock) && measuredNumber(node.blockNumber)
    && Number.isInteger(node.blockNumber) && summary.bestBlock > node.blockNumber) {
    const behind = summary.bestBlock - node.blockNumber;
    reasons.push(`${behind.toLocaleString('en-US')} ${behind === 1 ? 'block' : 'blocks'} behind observed head`);
  }
  return reasons;
}

/** Filter a copy, retaining the payload's original values and order. */
export function selectedNodes(payload: StatsNodesPayload | null, query: NewQuery): StatsNode[] {
  if (!payload) return [];
  const needle = query.q.trim().toLocaleLowerCase('en-US');
  return payload.nodes.filter(node => {
    if (query.net !== 'all' && node.chainId !== query.net) return false;
    if (needle && ![node.name, node.clientType, node.clientVersion, node.network, node.coinbase, node.chainId]
      .filter(Boolean).join(' ').toLocaleLowerCase('en-US').includes(needle)) return false;
    if (query.filter === 'review') return nodeReviewReasons(node, payload.network).length > 0;
    if (query.filter === 'syncing') return node.syncing === true;
    if (query.filter === 'unmeasured') return missingNodeFields(node).length > 0;
    return true;
  });
}

export function metricText(value: number | null | undefined, unit = ''): string {
  if (!measuredNumber(value)) return 'Not measured';
  return `${value.toLocaleString('en-US', { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ''}`;
}
