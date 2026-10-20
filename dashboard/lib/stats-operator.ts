/**
 * #1207 — pure, client-safe helpers for the /stats operator view of one chain:
 * per-node validator role (from the node's OWN coinbase vs the chain's
 * validator set), chain txpool summary, and seated-masternode coverage.
 * Every output is measured-or-unmeasured: nothing here turns "not reported"
 * into 0 or into another node's value.
 */
import type { StatsNode } from './hooks/useWebSocket';
import type { ValidatorSetCounts, ObservedProducer } from './xdpos-panel';

const ZERO = '0x' + '0'.repeat(40);

/** Lowercase 0x form; null when not a 20-byte address. Accepts the xdc prefix. */
export function normAddr(addr: string | null | undefined): string | null {
  if (!addr) return null;
  const hex = addr.trim().toLowerCase().replace(/^xdc/, '0x');
  return /^0x[0-9a-f]{40}$/.test(hex) ? hex : null;
}

export type ValidatorRole =
  | 'seated'
  | 'standby'
  /** Not seated and not a candidate (candidate list measured). */
  | 'not_masternode'
  /** Not seated; the chain exposes no standby/candidate list, so standby vs none is unknown. */
  | 'not_seated'
  /** No validator set for this chain, or the node reported no coinbase. */
  | 'unmeasured';

export function validatorRole(coinbase: string | null | undefined, set: ValidatorSetCounts | null): ValidatorRole {
  if (!set?.addresses || set.addresses.length === 0) return 'unmeasured';
  const a = normAddr(coinbase);
  if (a === null) return 'unmeasured';
  if (a === ZERO) return 'not_masternode'; // no etherbase configured: cannot sign blocks
  if (set.addresses.includes(a)) return 'seated';
  const standby = set.standbyAddresses ?? [];
  if (standby.includes(a)) return 'standby';
  // An empty standby list may mean "not exposed" — never claim "not a masternode" from it.
  return standby.length > 0 ? 'not_masternode' : 'not_seated';
}

export const VALIDATOR_ROLE_LABEL: Record<ValidatorRole, string> = {
  seated: 'Seated',
  standby: 'Standby',
  not_masternode: 'Not a masternode',
  not_seated: 'Not seated',
  unmeasured: '—',
};

/**
 * #1213 — the node table's Role column. `validatorRole` when the chain's
 * validator set is measured; otherwise an observed producer (coinbase sealed
 * a block in the sample window) is the only honest signal left; otherwise
 * unmeasured.
 */
export type NodeTableRole = ValidatorRole | 'producer';

export function nodeTableRole(
  coinbase: string | null | undefined,
  set: ValidatorSetCounts | null,
  producerAddresses: ReadonlySet<string> | null | undefined,
): NodeTableRole {
  const v = validatorRole(coinbase, set);
  if (v !== 'unmeasured') return v;
  const a = normAddr(coinbase);
  return a && a !== ZERO && producerAddresses?.has(a) ? 'producer' : 'unmeasured';
}

/** Sort rank: masternodes first (seated, standby), then observed producers, then full nodes, then unmeasured. */
export const NODE_ROLE_RANK: Record<NodeTableRole, number> = {
  seated: 0,
  standby: 1,
  producer: 2,
  not_masternode: 3,
  not_seated: 3,
  unmeasured: 4,
};

export const NODE_ROLE_LABEL: Record<NodeTableRole, string> = {
  seated: 'Seated',
  standby: 'Standby',
  producer: 'Producer',
  not_masternode: 'Full node',
  not_seated: 'Full node',
  unmeasured: '—',
};

export const NODE_ROLE_TITLE: Record<NodeTableRole, string> = {
  seated: "Seated masternode: this node's own reported coinbase is in the chain's current seated set (XDPoS_getMasternodesByNumber).",
  standby: "Standby masternode: this node's own reported coinbase is a Validator-contract candidate that is not seated this epoch.",
  producer:
    "Observed producer: this chain's validator set is unmeasured, but this node's own reported coinbase sealed a block in the observed window.",
  not_masternode: "Full node: this node's own reported coinbase is neither seated nor a Validator-contract candidate.",
  not_seated:
    "Full node (not seated). This chain's RPC exposes no standby/candidate list, so standby cannot be told apart from not-a-masternode.",
  unmeasured: 'Unmeasured: no validator set or observed producers for this chain, or this node reported no coinbase.',
};

export interface UnmonitoredMasternode {
  /** Lowercased 0x address. */
  address: string;
  role: 'seated' | 'standby';
}

/**
 * #1213 — seated/standby addresses that NO node in `nodes` reports as its own
 * coinbase (offline nodes still count as monitored: they have a row of their
 * own). Empty when the validator set is unmeasured.
 */
export function unmonitoredMasternodes(set: ValidatorSetCounts | null, nodes: readonly StatsNode[]): UnmonitoredMasternode[] {
  if (!set?.addresses || set.addresses.length === 0) return [];
  const monitored = new Set(nodes.map((n) => normAddr(n.coinbase)));
  const out: UnmonitoredMasternode[] = [];
  for (const address of set.addresses) if (!monitored.has(address)) out.push({ address, role: 'seated' });
  for (const address of set.standbyAddresses ?? []) if (!monitored.has(address)) out.push({ address, role: 'standby' });
  return out;
}

export interface TxpoolSummary {
  /** Live nodes on the chain. */
  nodes: number;
  pendingReporting: number;
  pendingMax: number | null;
  pendingMedian: number | null;
  queuedReporting: number;
  queuedMax: number | null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Per-node txpools are views of one shared mempool, so they are never summed:
 * the summary is max/median over the live nodes that reported a value.
 */
export function txpoolSummary(nodes: readonly StatsNode[]): TxpoolSummary {
  const live = nodes.filter((n) => n.active);
  const pending = live.map((n) => n.pending).filter((v): v is number => v != null);
  const queued = live.map((n) => n.queued).filter((v): v is number => v != null);
  return {
    nodes: live.length,
    pendingReporting: pending.length,
    pendingMax: pending.length ? Math.max(...pending) : null,
    pendingMedian: median(pending),
    queuedReporting: queued.length,
    queuedMax: queued.length ? Math.max(...queued) : null,
  };
}

export interface SeatedCoverageRow {
  address: string;
  /** Live monitored nodes whose OWN reported coinbase is this address. */
  nodeNames: string[];
  /** From observed producers; null when this address sealed nothing in the window. */
  lastBlockNumber: number | null;
  lastBlockTs: string | null;
  blocksInWindow: number | null;
}

/** One row per seated masternode; null when the validator set is unmeasured. */
export function seatedCoverage(
  set: ValidatorSetCounts | null,
  nodes: readonly StatsNode[],
  producers: readonly ObservedProducer[] | null,
): SeatedCoverageRow[] | null {
  if (!set?.addresses || set.addresses.length === 0) return null;
  const byMiner = new Map((producers ?? []).map((p) => [normAddr(p.miner), p]));
  return set.addresses.map((address) => {
    const p = byMiner.get(address);
    return {
      address,
      nodeNames: nodes.filter((n) => n.active && normAddr(n.coinbase) === address).map((n) => n.name),
      lastBlockNumber: p?.lastBlockNumber ?? null,
      lastBlockTs: p?.lastBlockTs ?? null,
      blocksInWindow: producers ? (p?.blocks ?? 0) : null,
    };
  });
}

/** Last block sealed by this node's own coinbase, from observed producers; null = none observed / no coinbase. */
export function lastSealedBy(
  coinbase: string | null | undefined,
  producers: readonly ObservedProducer[] | null,
): { number: number; ts: string | null } | null {
  const a = normAddr(coinbase);
  if (a === null || a === ZERO || !producers) return null;
  const p = producers.find((x) => normAddr(x.miner) === a);
  return p?.lastBlockNumber != null ? { number: p.lastBlockNumber, ts: p.lastBlockTs ?? null } : null;
}
