/**
 * Fork schedule for ANY chain id, read from its genesis `config` (#1266).
 *
 * NETWORK_UPGRADES (lib/network-upgrades.ts) is a hand-curated list for a few
 * well-known networks. Every other chain (devnets such as 20199, 20200, 20120)
 * gets its schedule from the genesis file an operator uploads once
 * (POST /api/v1/network/genesis). This module is the pure part: genesis JSON in,
 * NetworkSchedule out. No I/O.
 *
 * Rules:
 *  - Every numeric `<name>Block` field of `config` (and of `config.XDPoS`) is a
 *    fork row. Known names get their proper label; unknown ones are still shown
 *    (label derived from the key), so a new fork needs no SkyNet change.
 *  - `<name>Time` fields (Ethereum timestamp forks) are shown with their
 *    timestamp; they have no activation block.
 *  - A block >= 999,999,999 is the XDC "disabled" sentinel: not scheduled.
 *  - XDPoS: `v2.switchBlock` = XDPoS V2 switch; `pqConsensusBlock` = PQ consensus,
 *    and the PQ key registry is deployed 2 epochs earlier (node Finalize rule).
 *    `pqTxBlock` (PQ accounts) and `pqQCPruneBlock` (prunable QC signatures)
 *    are labelled through KNOWN.
 */
import type { NetworkSchedule, NetworkUpgrade, UpgradeKind } from '@/lib/network-upgrades';

/** XDC uses this (or larger) block number to mean "fork switched off". */
export const DISABLED_BLOCK_SENTINEL = 999_999_999;

interface KnownFork {
  name: string;
  kind: UpgradeKind;
  alias?: string;
  note?: string;
}

/** Known genesis keys (without the Block/Time suffix), in geth / XDC naming. */
const KNOWN: Record<string, KnownFork> = {
  homestead: { name: 'Homestead', kind: 'ethereum' },
  daoFork: { name: 'DAO fork', kind: 'ethereum' },
  eip150: { name: 'EIP-150', kind: 'ethereum' },
  eip155: { name: 'EIP-155', kind: 'ethereum' },
  eip158: { name: 'EIP-158', kind: 'ethereum' },
  byzantium: { name: 'Byzantium', kind: 'ethereum' },
  constantinople: { name: 'Constantinople', kind: 'ethereum' },
  petersburg: { name: 'Petersburg', kind: 'ethereum' },
  istanbul: { name: 'Istanbul', kind: 'ethereum' },
  muirGlacier: { name: 'Muir Glacier', kind: 'ethereum' },
  berlin: { name: 'Berlin', kind: 'ethereum' },
  london: { name: 'London', kind: 'ethereum' },
  arrowGlacier: { name: 'Arrow Glacier', kind: 'ethereum' },
  grayGlacier: { name: 'Gray Glacier', kind: 'ethereum' },
  merge: { name: 'Paris', kind: 'ethereum', alias: 'The Merge', note: 'Marker only on XDPoS chains' },
  mergeNetsplit: { name: 'Paris', kind: 'ethereum', alias: 'The Merge' },
  shanghai: { name: 'Shanghai', kind: 'ethereum', alias: 'Shapella' },
  eip1559: { name: 'EIP-1559 fee market', kind: 'ethereum' },
  cancun: { name: 'Cancun', kind: 'ethereum', alias: 'Dencun' },
  prague: { name: 'Prague', kind: 'ethereum', alias: 'Pectra' },
  osaka: { name: 'Osaka', kind: 'ethereum', alias: 'Fusaka' },
  amsterdam: { name: 'Amsterdam', kind: 'ethereum', alias: 'Glamsterdam' },
  verkle: { name: 'Verkle', kind: 'ethereum' },
  tip2019: { name: 'TIP2019', kind: 'xdc' },
  tipSigning: { name: 'TIPSigning', kind: 'xdc' },
  tipRandomize: { name: 'TIPRandomize', kind: 'xdc' },
  tipIncreaseMasternodes: { name: 'TIPIncreaseMasternodes', kind: 'xdc' },
  denylist: { name: 'Denylist', kind: 'xdc' },
  tipNoHalvingMNReward: { name: 'TIPNoHalvingMNReward', kind: 'xdc' },
  tipXDCX: { name: 'TIPXDCX', kind: 'xdc' },
  tipXDCXLending: { name: 'TIPXDCXLending', kind: 'xdc' },
  tipXDCXCancellationFee: { name: 'TIPXDCXCancellationFee', kind: 'xdc' },
  tipTRC21Fee: { name: 'TIPTRC21Fee', kind: 'xdc' },
  gas50x: { name: 'Gas50x', kind: 'xdc' },
  gas2500x: { name: 'Gas2500x', kind: 'xdc' },
  tipXDCXMinerDisable: { name: 'TIPXDCXMinerDisable', kind: 'xdc' },
  tipXDCXReceiverDisable: { name: 'TIPXDCXReceiverDisable', kind: 'xdc' },
  dynamicGasLimit: { name: 'DynamicGasLimit', kind: 'xdc' },
  tipUpgradeReward: { name: 'TIPUpgradeReward', kind: 'xdc' },
  tipUpgradePenalty: { name: 'TIPUpgradePenalty', kind: 'xdc' },
  tipEpochHalving: { name: 'TIPEpochHalving', kind: 'xdc' },
  // Post-quantum XDPoS forks (XDCIndia/XDC-PQ-devnet), read from config.XDPoS.
  pqTx: {
    name: 'PQ accounts (ML-DSA transactions + verify precompiles)', kind: 'xdc',
    note: 'Transaction type 0x50 signed with ML-DSA-44 from PQ addresses; verify precompiles 0x…0120 (ML-DSA-44), 0x…0113 (ML-DSA-65), 0x…0115 (SLH-DSA)',
  },
  pqQCPrune: {
    name: 'PQ QC signature pruning', kind: 'xdc',
    note: 'QCs carry SigRoot and the block hash leaves out QC signatures, so nodes run with --pq.qcprune can drop them after the retain window',
  },
};

/** Keys that end in Block/Time but are not forks. */
const NOT_A_FORK = new Set(['terminalTotalDifficultyPassed', 'mergeForkBlock']);

/** Label for a key nobody listed yet: "tipFooBar" -> "TIPFooBar", "fooBar" -> "FooBar". */
function deriveForkName(stem: string): { name: string; kind: UpgradeKind } {
  if (/^tip[A-Z0-9]/.test(stem)) return { name: `TIP${stem.slice(3)}`, kind: 'xdc' };
  return { name: stem.charAt(0).toUpperCase() + stem.slice(1), kind: 'ethereum' };
}

function asBlock(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(v)) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export type GenesisScheduleResult =
  | {
      ok: true;
      schedule: NetworkSchedule;
      /** XDPoS block period (seconds) when the genesis has one. */
      blockPeriodSeconds: number | null;
      /** XDPoS epoch length when the genesis has one. */
      epochLength: number | null;
    }
  | { ok: false; error: string };

/** The `config` object of a genesis file, or the config itself. */
export function extractGenesisConfig(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  if (isRecord(input.config)) return input.config;
  if ('chainId' in input) return input;
  return null;
}

/**
 * Turn a genesis file (or its `config`) into a fork schedule.
 * `expectedChainId`, when given, must equal `config.chainId`.
 */
export function scheduleFromGenesis(
  input: unknown,
  opts: { label?: string; expectedChainId?: number } = {}
): GenesisScheduleResult {
  const config = extractGenesisConfig(input);
  if (!config) return { ok: false, error: 'not a genesis file: no "config" object with a chainId' };
  const chainId = asBlock(config.chainId);
  if (chainId === undefined || chainId <= 0 || chainId > 2_147_483_647) {
    return { ok: false, error: 'config.chainId must be a positive integer (int32)' };
  }
  if (opts.expectedChainId !== undefined && opts.expectedChainId !== chainId) {
    return { ok: false, error: `genesis chainId ${chainId} does not match chainId ${opts.expectedChainId}` };
  }

  const rows: NetworkUpgrade[] = [];
  const add = (u: NetworkUpgrade) => rows.push(u);

  const addForkKey = (key: string, value: unknown) => {
    if (NOT_A_FORK.has(key)) return;
    const m = /^(.+?)(Block|Time)$/.exec(key);
    if (!m) return;
    const [, stem, unit] = m as unknown as [string, string, 'Block' | 'Time'];
    const n = asBlock(value);
    if (n === undefined) return;
    const known = KNOWN[stem];
    const { name, kind } = known ?? deriveForkName(stem);
    if (unit === 'Time') {
      add({
        name, alias: known?.alias, kind, block: null, timestamp: n,
        note: `Activates at timestamp ${n} (${new Date(n * 1000).toISOString().replace('.000Z', 'Z')})`,
      });
      return;
    }
    if (n >= DISABLED_BLOCK_SENTINEL) {
      add({ name, alias: known?.alias, kind, block: null, note: `Disabled in genesis (${key} = ${n})` });
      return;
    }
    add({ name, alias: known?.alias, kind, block: n, note: known?.note });
  };

  for (const [key, value] of Object.entries(config)) addForkKey(key, value);

  // XDPoS consensus section.
  let blockPeriodSeconds: number | null = null;
  let epochLength: number | null = null;
  const xdpos = isRecord(config.XDPoS) ? config.XDPoS : null;
  if (xdpos) {
    blockPeriodSeconds = asBlock(xdpos.period) ?? null;
    if (blockPeriodSeconds === 0) blockPeriodSeconds = null;
    epochLength = asBlock(xdpos.epoch) ?? null;
    if (epochLength === 0) epochLength = null;

    const v2 = isRecord(xdpos.v2) ? xdpos.v2 : null;
    const switchBlock = v2 ? asBlock(v2.switchBlock) : undefined;
    if (switchBlock !== undefined) {
      if (switchBlock >= DISABLED_BLOCK_SENTINEL) {
        add({ name: 'XDPoS V2 switch', kind: 'xdc', block: null, note: `Disabled in genesis (v2.switchBlock = ${switchBlock})` });
      } else {
        add({ name: 'XDPoS V2 switch', kind: 'xdc', block: switchBlock });
      }
    }

    const pq = asBlock(xdpos.pqConsensusBlock);
    if (pq !== undefined && pq < DISABLED_BLOCK_SENTINEL) {
      if (epochLength !== null && pq >= 2 * epochLength) {
        add({
          name: 'PQ key registry deployed', kind: 'xdc', block: pq - 2 * epochLength,
          note: 'ML-DSA key registry system contract (pqConsensusBlock − 2 × epoch)',
        });
      }
      add({
        name: 'PQ consensus (ML-DSA votes / QC / TC)', kind: 'xdc', block: pq,
        note: 'Gap block; masternodes without a registered PQ key are dropped from the next epoch',
      });
    }

    // Any other *Block field inside XDPoS (future consensus forks).
    for (const [key, value] of Object.entries(xdpos)) {
      if (key === 'pqConsensusBlock') continue;
      addForkKey(key, value);
    }
  }

  // Order by block (unscheduled last). On a tie keep Ethereum forks first and
  // consensus (XDC) forks last, so forkStatus() — which takes the last listed
  // fork at a block — reports the consensus change as the active one.
  const kindRank = (u: NetworkUpgrade) => (u.kind === 'ethereum' ? 0 : 1);
  const indexed = rows.map((u, i) => ({ u, i }));
  indexed.sort((a, b) =>
    (a.u.block ?? Infinity) - (b.u.block ?? Infinity) ||
    (a.u.timestamp ?? 0) - (b.u.timestamp ?? 0) ||
    kindRank(a.u) - kindRank(b.u) ||
    a.i - b.i
  );

  return {
    ok: true,
    schedule: {
      chainId,
      label: opts.label?.trim() || `Chain ${chainId}`,
      upgrades: indexed.map((x) => x.u),
      source: 'genesis',
      ...(blockPeriodSeconds !== null ? { blockPeriodSeconds } : {}),
    },
    blockPeriodSeconds,
    epochLength,
  };
}
