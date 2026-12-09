/**
 * PQ progress: one stage per chain per dimension, derived ONLY from evidence
 * SkyNet has — a live measurement (lib/pq-status.ts), a declaration
 * (lib/pq-declarations.ts), a fork schedule (lib/network-upgrades.ts) or a
 * GitHub issue in this repo. No evidence -> "Not tracked". Never a guess.
 *
 * Pure and dependency-free (client-safe): the page can derive the static
 * part with no server data at all.
 */
import { chainLabel, listRegisteredChainIds, sortChainIdsByFavourite } from './chains';
import { PQ_CHAIN_IDS, PQ_DECLARATIONS, type PqLayer } from './pq-declarations';
import {
  DEFAULT_AVG_BLOCK_TIME_SECONDS, NETWORK_UPGRADES, computeUpgradeEta, forkStatus, getNetworkSchedule,
} from './network-upgrades';
import type { PqStatusResult } from './pq-status';

export const REPO_URL = 'https://github.com/XDCIndia/SkyNet';

/** The ordered ladder. Rank = index + 1. */
export const STAGES = [
  'Research', 'Draft spec', 'Devnet', 'Public testnet', 'Live on mainnet', 'On by default', 'Already PQ',
] as const;
export type LadderStage = (typeof STAGES)[number];
/** Off-ladder: measured classical cryptography, or nothing to go on. */
export type Stage = LadderStage | 'Classical' | 'Not tracked';
export const STAGE_ORDER: readonly Stage[] = [...STAGES, 'Classical', 'Not tracked'];

/** How SkyNet assigns each stage. Shown on the page next to the legend. */
export const STAGE_RULES: Record<Stage, string> = {
  Research: 'A cited source says the chain is studying the change. No SkyNet chain has one today.',
  'Draft spec': 'A fork schedule, declaration or issue names the scheme and its activation block. SkyNet has not seen the chain reach that block.',
  Devnet: 'On a devnet: SkyNet measured post-quantum cryptography, or the observed tip passed the scheduled activation block.',
  'Public testnet': 'The same evidence as Devnet, on a public testnet.',
  'Live on mainnet': 'The same evidence as Devnet, on mainnet. The old keys still work.',
  'On by default': 'A cited source says post-quantum is the default. Not derived automatically.',
  'Already PQ': 'A cited source says no classical route remains. Not derived automatically.',
  Classical: 'SkyNet measured classical cryptography and no schedule or declaration says otherwise.',
  'Not tracked': 'SkyNet has no measurement, declaration, schedule or issue for this cell.',
};

export const DIMENSIONS = [
  { key: 'accounts', label: 'Accounts', level: true, done: 'Users can move their funds to post-quantum signatures.' },
  { key: 'consensus', label: 'Consensus', level: true, done: 'Validators sign blocks and votes with post-quantum keys.' },
  { key: 'oldKeys', label: 'Old keys', level: false, done: 'Classical keys are retired or have a migration deadline.' },
  { key: 'apps', label: 'Apps', level: false, done: 'Contracts and wallets verify post-quantum signatures.' },
  { key: 'data', label: 'Data', level: false, done: 'Stored and committed data stays safe against quantum attack.' },
  { key: 'proofs', label: 'Proofs', level: false, done: 'Proof systems do not depend on elliptic curves.' },
  { key: 'bridges', label: 'Bridges', level: false, done: 'Bridges verify post-quantum signatures or proofs.' },
  { key: 'network', label: 'Network', level: false, done: 'P2P handshake and RPC transport use post-quantum key exchange.' },
] as const;
export type DimKey = (typeof DIMENSIONS)[number]['key'];
type Level = 'accounts' | 'consensus';

export type SourceKind = 'measured' | 'schedule' | 'declared' | 'issue' | 'none';
export interface Source {
  kind: SourceKind;
  label: string;
  /** In-app link (fork schedule, chain page). */
  href?: string;
  /** Issue number in this repo. */
  issue?: number;
}

export interface StageCell {
  stage: Stage;
  /** 1..7 on the ladder, 0 off it. */
  rank: number;
  /** Short basis shown in the cell: "Measured", "Block 2,700", "#1266". */
  basis: string;
  detail: string;
  source: Source;
}

export type Tier = 'mainnet' | 'testnet' | 'devnet';
export type MilestoneStatus = 'upcoming' | 'tip-unknown' | 'reached';
export interface Milestone {
  chainId: number;
  chainLabel: string;
  title: string;
  description: string;
  type: 'Mainnet target' | 'Testnet target' | 'Devnet target';
  pq: boolean;
  block: number;
  status: MilestoneStatus;
  blocksRemaining: number | null;
  etaSeconds: number | null;
  /** ISO time: now + ETA from the observed tip and block period. null = date not set. */
  etaAt: string | null;
  source: Source;
}

export interface ChainProgress {
  chainId: number;
  label: string;
  tier: Tier;
  tip: number | null;
  cells: Record<DimKey, StageCell>;
  /** A ladder stage or a classical measurement in any cell. */
  hasEvidence: boolean;
  next: Milestone | null;
}

export interface LevelSummary {
  key: Level;
  label: string;
  done: string;
  total: number;
  /** Chains at "On by default" or "Already PQ". */
  fullyPq: number;
  /** Chains whose ladder stage rests on a live measurement. */
  measuredPq: number;
  buckets: { stage: Stage; chains: { chainId: number; label: string }[] }[];
}

export interface PqProgress {
  checkedAt: string;
  chains: ChainProgress[];
  levels: LevelSummary[];
  milestones: Milestone[];
  errors: string[];
}

export interface TipInput { lastBlockNumber: number | null; historicalPeriodMs: number | null }

/** Every chain SkyNet lists statically: registry, fork schedules, PQ declarations. */
export const PQ_PROGRESS_CHAIN_IDS: readonly number[] = sortChainIdsByFavourite([
  ...new Set([...listRegisteredChainIds(), ...NETWORK_UPGRADES.map((n) => n.chainId), ...PQ_CHAIN_IDS]),
]);

const tierOf = (id: number): Tier => (id === 50 ? 'mainnet' : id === 51 ? 'testnet' : 'devnet');
const TIER_STAGE: Record<Tier, LadderStage> = { mainnet: 'Live on mainnet', testnet: 'Public testnet', devnet: 'Devnet' };
const TIER_TYPE: Record<Tier, Milestone['type']> = { mainnet: 'Mainnet target', testnet: 'Testnet target', devnet: 'Devnet target' };
const n = (v: number) => v.toLocaleString('en-US');
const rankOf = (s: Stage) => (STAGES as readonly string[]).indexOf(s) + 1;

/** Issue that introduced a chain's own fork schedule. */
const SCHEDULE_ISSUE: Record<number, number> = { 5051: 1269 };

interface PlanItem { level: Level | 'apps' | null; title: string; note: string; block: number; pq: boolean; source: Source }

/**
 * Schedules that exist only in an issue (no NETWORK_UPGRADES entry yet).
 * #1266 (open): chain 20199, block numbers read from its genesis. Ignored as
 * soon as the chain gets its own schedule entry.
 */
const ISSUE_PLANS: Record<number, { issue: number; items: Omit<PlanItem, 'source' | 'pq'>[] }> = {
  20199: {
    issue: 1266,
    items: [
      { level: null, title: 'PQ key registry deployed', block: 1_350, note: 'ML-DSA key registry system contract, two epochs before the PQ fork.' },
      { level: null, title: 'PQ key registration opens', block: 1_800, note: 'Masternodes can register ML-DSA keys from Constantinople until block 3,150.' },
      { level: 'consensus', title: 'PQ consensus (ML-DSA votes / QC / TC)', block: 3_150, note: 'Gap block. Masternodes without a registered PQ key are dropped from the next epoch.' },
    ],
  },
};

// Accounts = a PQ account/tx type users can move funds to. A protocol verifier (precompile, opcode) is Apps (PQ Tracker method).
const LAYER_LEVEL: Partial<Record<PqLayer, PlanItem['level']>> = {
  execution_transactions: 'accounts', contract_verifiers: 'apps', block_signature: 'consensus', validator_keys: 'consensus', attestation_aggregation: 'consensus',
};

/** PQ plan items for a chain: own fork schedule, then declarations, then issue-only plans. */
function planItems(chainId: number): PlanItem[] {
  const own = NETWORK_UPGRADES.find((s) => s.chainId === chainId);
  const decl = Object.entries(PQ_DECLARATIONS[chainId]?.layers ?? {}) as [PqLayer, { scheduledAtBlock?: number; note?: string; scheme: string }][];
  const items: PlanItem[] = [];
  const issue = SCHEDULE_ISSUE[chainId];
  for (const u of own?.upgrades ?? []) {
    if (!u.pq || u.block === null) continue;
    const layer = decl.find(([, d]) => d.scheduledAtBlock === u.block)?.[0];
    items.push({
      // ponytail: name regex only when no declaration ties the row to a layer; add a `level` field to NetworkUpgrade if more PQ row kinds appear.
      level: (layer && LAYER_LEVEL[layer]) ?? (/consensus/i.test(u.name) ? 'consensus' : /precompile|opcode/i.test(u.name) ? 'apps' : null),
      title: u.name, note: u.note ?? '', block: u.block, pq: true,
      source: { kind: 'schedule', label: `Fork schedule, chain ${chainId}${issue ? ` (#${issue})` : ''}`, href: `/network/upgrades?net=${chainId}`, issue },
    });
  }
  for (const [layer, d] of decl) {
    if (d.scheduledAtBlock == null || d.scheduledAtBlock === 0 /* genesis-registered keys are not a fork milestone */ || items.some((i) => i.block === d.scheduledAtBlock)) continue;
    items.push({
      level: LAYER_LEVEL[layer] ?? null, title: d.note ?? d.scheme, note: '', block: d.scheduledAtBlock, pq: true,
      source: { kind: 'declared', label: 'PQ declaration (#1268)', issue: 1268 },
    });
  }
  const plan = own ? undefined : ISSUE_PLANS[chainId];
  for (const i of plan?.items ?? []) {
    items.push({ ...i, pq: true, source: { kind: 'issue', label: `Issue #${plan!.issue}: proposed schedule`, issue: plan!.issue } });
  }
  return items;
}

const cell = (stage: Stage, basis: string, detail: string, source: Source): StageCell => ({ stage, rank: rankOf(stage), basis, detail, source });
const NONE: Source = { kind: 'none', label: 'No source' };

function plannedCell(item: PlanItem, tier: Tier, tip: number | null): StageCell {
  const where = `${item.title} at block ${n(item.block)}${item.note ? ` (${item.note.replace(/\.$/, '')})` : ''}.`;
  if (tip !== null && tip >= item.block) {
    return cell(TIER_STAGE[tier], `Block ${n(item.block)} passed`, `${where} Observed tip ${n(tip)} is past it. Activation follows from the schedule; SkyNet has not measured this layer.`, item.source);
  }
  return cell('Draft spec', `Block ${n(item.block)}`, `${where} ${tip === null ? 'SkyNet has no tip for this chain, so activation is not confirmed.' : `Observed tip ${n(tip)}; ${n(item.block - tip)} blocks to go.`}`, item.source);
}

const firstItem = (items: PlanItem[], level: PlanItem['level']) => items.filter((i) => i.level === level).sort((a, b) => a.block - b.block)[0];

function levelCell(level: Level, chainId: number, tier: Tier, tip: number | null, items: PlanItem[], status: PqStatusResult | undefined): StageCell {
  const row = (l: PqLayer) => status?.rows.find((r) => r.layer === l);
  const main = row(level === 'consensus' ? 'block_signature' : 'execution_transactions');
  const measured = main?.evidence.source === 'measured' ? main : undefined;
  const src = (r: NonNullable<typeof main>): Source => ({ kind: 'measured', label: `Measured ${r.evidence.measuredAt?.slice(0, 16).replace('T', ' ')} UTC, ${r.evidence.origin}`, href: `/?net=${chainId}` });
  const pq = level === 'consensus' ? !!status?.chip.startsWith('PQ') : !!measured?.status.startsWith('PQ');
  if (measured && pq) {
    const key = level === 'consensus' ? row('validator_keys') : undefined;
    const what = level === 'consensus'
      ? `Block signature ${measured.evidence.value}${key?.evidence.source === 'measured' ? `, validator key ${key.evidence.value}` : ''}`
      : `Transactions: ${measured.evidence.value}`;
    return cell(TIER_STAGE[tier], 'Measured', `${what}. Scheme: ${measured.scheme ?? 'not identified'}${measured.status === 'PQ' ? '' : ' (non-standard parameters)'}.`, src(measured));
  }
  const item = firstItem(items, level);
  if (item) return plannedCell(item, tier, tip);
  if (measured?.status === 'Classical') {
    return cell('Classical', 'Measured', `${level === 'consensus' ? 'Block signature' : 'Transactions'}: ${measured.evidence.value} (${measured.scheme ?? 'classical'}). No schedule or declaration for a post-quantum route.`, src(measured));
  }
  const isDefault = getNetworkSchedule(chainId)?.isDefault;
  return cell('Not tracked', 'No evidence', isDefault
    ? 'No measurement, declaration or schedule of its own. The fork-schedule page shows the default "latest private" profile for this chain; a default is not evidence.'
    : 'No measurement, declaration or schedule for a post-quantum route.', NONE);
}

const statusRank: Record<MilestoneStatus, number> = { upcoming: 0, 'tip-unknown': 1, reached: 2 };
const byWhen = (a: Milestone, b: Milestone) =>
  statusRank[a.status] - statusRank[b.status]
  || (a.status === 'upcoming' ? (a.etaSeconds as number) - (b.etaSeconds as number) : 0)
  || (a.status === 'reached' ? b.block - a.block : a.block - b.block)
  || a.chainId - b.chainId;

export function buildPqProgress(args: {
  tips?: Record<number, TipInput | undefined>;
  statuses?: Record<number, PqStatusResult | undefined>;
  now?: Date;
  errors?: string[];
  chainIds?: readonly number[];
}): PqProgress {
  const now = args.now ?? new Date();
  const ids = args.chainIds ?? PQ_PROGRESS_CHAIN_IDS;
  const all: Milestone[] = [];

  const chains = ids.map((chainId): ChainProgress => {
    const tier = tierOf(chainId);
    const label = chainLabel(chainId);
    const tipIn = args.tips?.[chainId];
    const tip = tipIn?.lastBlockNumber ?? null;
    const periodS = tipIn?.historicalPeriodMs ? tipIn.historicalPeriodMs / 1000 : DEFAULT_AVG_BLOCK_TIME_SECONDS;
    const items = planItems(chainId);
    const status = args.statuses?.[chainId];

    const untracked = (detail: string) => cell('Not tracked', 'No evidence', detail, NONE);
    const generic = untracked('SkyNet has no measurement, declaration or schedule for this dimension.');
    const apps = firstItem(items, 'apps');
    // A measured verifier probe (known-answer eth_call) beats the schedule alone.
    const verifier = status?.rows.find((r) => r.layer === 'contract_verifiers');
    const appsMeasured = verifier?.evidence.source === 'measured' && verifier.status.startsWith('PQ')
      ? cell(TIER_STAGE[tier], 'Measured', `Verify precompiles: ${verifier.evidence.value}. Scheme: ${verifier.scheme ?? 'not identified'}.`, { kind: 'measured', label: `Measured ${verifier.evidence.measuredAt?.slice(0, 16).replace('T', ' ')} UTC, ${verifier.evidence.origin}`, href: `/?net=${chainId}` })
      : null;
    const cells: Record<DimKey, StageCell> = {
      accounts: levelCell('accounts', chainId, tier, tip, items, status),
      consensus: levelCell('consensus', chainId, tier, tip, items, status),
      oldKeys: generic, apps: appsMeasured ?? (apps ? plannedCell(apps, tier, tip) : generic), data: generic, proofs: generic, bridges: generic,
      network: chainId in PQ_DECLARATIONS ? untracked('P2P handshake and RPC TLS are not measurable from SkyNet.') : generic,
    };

    // Milestones: PQ plan items, plus the next ordinary fork on a chain with its own schedule.
    const own = NETWORK_UPGRADES.some((s) => s.chainId === chainId);
    const next = own ? forkStatus(chainId, tip)?.next : null;
    if (next && next.block !== null && !next.pq) {
      items.push({ level: null, title: next.alias ? `${next.name} (${next.alias})` : next.name, note: next.note ?? '', block: next.block, pq: false,
        source: { kind: 'schedule', label: `Fork schedule, chain ${chainId}`, href: `/network/upgrades?net=${chainId}` } });
    }
    const mine = items.map((i): Milestone => {
      const eta = tip === null ? null : computeUpgradeEta(tip, periodS, i.block);
      return {
        chainId, chainLabel: label, title: i.title, description: i.note, type: TIER_TYPE[tier], pq: i.pq, block: i.block,
        status: tip === null ? 'tip-unknown' : eta ? 'upcoming' : 'reached',
        blocksRemaining: eta?.blocksRemaining ?? null, etaSeconds: eta?.etaSeconds ?? null,
        etaAt: eta ? new Date(now.getTime() + eta.etaSeconds * 1000).toISOString() : null,
        source: i.source,
      };
    }).sort(byWhen);
    all.push(...mine);

    return {
      chainId, label, tier, tip, cells,
      hasEvidence: Object.values(cells).some((c) => c.stage !== 'Not tracked'),
      next: mine.find((m) => m.status !== 'reached') ?? null,
    };
  });

  // Evidence first (highest stage, then classical measurements), registry order within a group.
  const score = (c: ChainProgress) => Math.max(c.cells.accounts.rank, c.cells.consensus.rank) * 2 + (c.hasEvidence ? 1 : 0);
  const sorted = [...chains].sort((a, b) => score(b) - score(a));

  const levels = DIMENSIONS.filter((d) => d.level).map((d): LevelSummary => {
    const key = d.key as Level;
    return {
      key, label: d.label, done: d.done, total: chains.length,
      fullyPq: chains.filter((c) => c.cells[key].rank >= 6).length,
      measuredPq: chains.filter((c) => c.cells[key].rank > 0 && c.cells[key].source.kind === 'measured').length,
      buckets: STAGE_ORDER.map((stage) => ({
        stage, chains: sorted.filter((c) => c.cells[key].stage === stage).map((c) => ({ chainId: c.chainId, label: c.label })),
      })),
    };
  });

  return { checkedAt: now.toISOString(), chains: sorted, levels, milestones: all.sort(byWhen), errors: args.errors ?? [] };
}
