/**
 * Network upgrade (hard fork) schedule per XDC network.
 *
 * XDC activates every fork by BLOCK NUMBER. Sources, read 2026-10-19:
 *   - Chains 50 / 51 / 551 / 5551: XDCIndia/go-ethereum `params/config.go`
 *     (XDC*ChainConfig) and `consensus/XDPoS/network_constants.go`.
 *   - Chain 2030 (net2030): its genesis, as tabulated in
 *     XDCIndia/go-ethereum#1656; Amsterdam per #1653.
 *   - Chain 20199 (PQ devnet): its genesis of 2026-12-05 (#1266).
 * Update this file when a fork block changes on go-ethereum main.
 *
 * Any OTHER chain id gets its schedule from an uploaded genesis file
 * (POST /api/v1/network/genesis, lib/genesis-schedule.ts, #1266). A built-in
 * entry here always wins over an upload for the same chain id.
 */

export type UpgradeKind = 'ethereum' | 'xdc';

export interface NetworkUpgrade {
  /** Execution-layer fork name, e.g. "Amsterdam". */
  name: string;
  /** Ethereum's combined (EL+CL) upgrade name, e.g. "Glamsterdam". */
  alias?: string;
  kind: UpgradeKind;
  /** Activation block; null = not scheduled on this network (or time-activated). */
  block: number | null;
  /** Unix activation time, for Ethereum-style timestamp forks (`<name>Time` in genesis). */
  timestamp?: number;
  note?: string;
}

export interface NetworkSchedule {
  chainId: number;
  label: string;
  upgrades: NetworkUpgrade[];
  /** 'builtin' = curated in this file; 'genesis' = derived from an uploaded genesis (#1266). */
  source?: 'builtin' | 'genesis';
  /** Block period in seconds when known (XDPoS `period`), for ETAs. */
  blockPeriodSeconds?: number;
}

const eth = (name: string, block: number | null, alias?: string, note?: string): NetworkUpgrade => ({
  name, alias, kind: 'ethereum', block, note,
});
const xdc = (name: string, block: number | null, note?: string): NetworkUpgrade => ({
  name, kind: 'xdc', block, note,
});

export const NETWORK_UPGRADES: NetworkSchedule[] = [
  {
    chainId: 50,
    label: 'XDC Mainnet',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150 / EIP-155 / EIP-158', 2, undefined, 'EIP-150 at 2; EIP-155/158 at 3'),
      eth('Byzantium', 4),
      xdc('TIPSigning', 3_000_000),
      xdc('TIPRandomize', 3_464_000),
      xdc('TIPIncreaseMasternodes', 5_000_000),
      xdc('TIPXDCX / Lending / CancellationFee / TRC21Fee / NoHalvingMNReward', 38_383_838),
      eth('Constantinople / Petersburg / Istanbul', 76_321_000),
      eth('Berlin', 76_321_000),
      eth('London', 76_321_000, undefined, 'EIP-1559 fee market activates separately'),
      eth('Paris', 76_321_000, 'The Merge', 'Marker only: XDC has no proof-of-stake beacon chain'),
      eth('Shanghai', 76_321_000, 'Shapella'),
      xdc('XDPoS V2 switch', 80_370_000),
      xdc('Gas50x', 80_370_000),
      xdc('TIPXDCXMinerDisable', 80_370_000),
      xdc('TIPXDCXReceiverDisable', 80_370_900),
      eth('EIP-1559 fee market', 98_800_200),
      eth('Cancun', 98_802_000, 'Dencun'),
      eth('Prague', null, 'Pectra'),
      eth('Osaka', null, 'Fusaka'),
      eth('Amsterdam', null, 'Glamsterdam', 'Needs an XDC protocol decision and an XDPoSChain release'),
    ],
  },
  {
    chainId: 51,
    label: 'XDC Apothem',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150 / EIP-155 / EIP-158', 2, undefined, 'EIP-150 at 2; EIP-155/158 at 3'),
      eth('Byzantium', 4),
      xdc('TIPSigning', 3_000_000),
      xdc('TIPRandomize', 3_464_000),
      xdc('TIPIncreaseMasternodes', 5_000_000),
      xdc('TIPXDCX / Lending / CancellationFee / TRC21Fee / NoHalvingMNReward', 23_779_191),
      xdc('XDPoS V2 switch', 56_828_700),
      xdc('Gas50x', 56_828_700),
      eth('Constantinople / Petersburg / Istanbul', 61_290_000),
      eth('Berlin', 61_290_000),
      eth('London', 61_290_000, undefined, 'EIP-1559 fee market activates separately'),
      eth('Paris', 61_290_000, 'The Merge', 'Marker only: XDC has no proof-of-stake beacon chain'),
      eth('Shanghai', 61_290_000, 'Shapella'),
      xdc('TIPXDCXMinerDisable', 61_290_000),
      xdc('TIPXDCXReceiverDisable', 66_825_000),
      eth('EIP-1559 fee market', 71_550_000),
      eth('Cancun', 71_551_800, 'Dencun'),
      xdc('TIPUpgradeReward / TIPUpgradePenalty', 83_600_000, 'XDPoSChain v2.8.0-testnet'),
      xdc('Gas2500x', 83_600_000, 'Base fee 625 gwei (XDPoSChain v2.9.0-testnet)'),
      xdc('DynamicGasLimit', 83_600_000),
      eth('Prague', 84_333_000, 'Pectra', 'XDPoSChain v3.0.0-testnet-1 (moved from 87,633,000)'),
      eth('Osaka', null, 'Fusaka'),
      eth('Amsterdam', null, 'Glamsterdam', 'Needs an XDC protocol decision and an XDPoSChain release'),
    ],
  },
  {
    chainId: 2040,
    label: 'Network 2040',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150', 2),
      eth('EIP-155 / EIP-158', 3),
      eth('Byzantium / Constantinople / Petersburg / Istanbul', 4),
      xdc('TIPSigning', 1_800),
      xdc('TIPRandomize', 3_600),
      xdc('TIPIncreaseMasternodes', 5_400),
      xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 7_200),
      eth('Berlin / London / Paris / Shanghai', 9_000, undefined, 'Paris is a marker only'),
      xdc('XDPoS V2 switch', 10_800),
      xdc('Gas50x', 10_800),
      xdc('TIPXDCXMinerDisable', 10_800),
      xdc('TIPXDCXReceiverDisable', 11_700),
      eth('EIP-1559 fee market', 12_600),
      xdc('Gas2500x', 12_600),
      eth('Cancun', 14_400, 'Dencun'),
      xdc('DynamicGasLimit', 16_200),
      xdc('TIPUpgradeReward', 16_200),
      xdc('TIPUpgradePenalty', 16_200),
      eth('Prague', 18_000, 'Pectra'),
      eth('Osaka', 19_800, 'Fusaka'),
      eth('Amsterdam', 21_600, 'Glamsterdam'),
    ],
  },
  {
    chainId: 551,
    label: 'XDC Devnet 551',
    upgrades: [
      eth('Frontier → Shanghai', 0, undefined, 'All pre-Cancun forks active from genesis'),
      xdc('All base TIP forks + XDCX', 0, 'Active from genesis'),
      xdc('XDPoS V2 switch', 2_700),
      eth('EIP-1559 fee market', 25_000),
      eth('Cancun', 25_000, 'Dencun'),
      eth('Prague', 50_000, 'Pectra'),
      xdc('TIPUpgradeReward / TIPUpgradePenalty', 50_000),
      xdc('DynamicGasLimit', 50_000),
      xdc('Gas2500x', 1_385_100),
      eth('Osaka', null, 'Fusaka'),
      eth('Amsterdam', null, 'Glamsterdam'),
    ],
  },
  {
    chainId: 5551,
    label: 'XDC Devnet 5551',
    upgrades: [
      eth('Frontier → London', 0, undefined, 'All pre-Cancun forks active from genesis'),
      xdc('XDPoS V2 switch', 2_700),
      eth('EIP-1559 fee market', 25_000),
      eth('Cancun', 25_000, 'Dencun'),
      eth('Prague', 50_000, 'Pectra'),
      xdc('TIPUpgradeReward / TIPUpgradePenalty', 50_000),
      eth('Osaka', null, 'Fusaka'),
      eth('Amsterdam', null, 'Glamsterdam', 'Sealers run the legacy dev-upgrade line; replace them first'),
    ],
  },
  {
    chainId: 2030,
    label: 'Network 2030',
    upgrades: [
      eth('Frontier → Byzantium', 0),
      xdc('TIPSigning / TIPRandomize / … / TIPNoHalvingMNReward', 450),
      xdc('TIPXDCX / Lending / CancellationFee / TRC21Fee', 1_350),
      xdc('XDPoS V2 switch', 2_700),
      eth('Berlin / London / Shanghai', 3_150, undefined, 'Paris is a marker only'),
      xdc('Gas50x', 3_150),
      xdc('TIPXDCXMinerDisable', 3_300),
      xdc('TIPXDCXReceiverDisable', 3_400),
      eth('EIP-1559 fee market', 3_600),
      xdc('Gas2500x', 3_600),
      eth('Cancun', 4_050, 'Dencun'),
      xdc('DynamicGasLimit', 4_500),
      xdc('TIPUpgradeReward', 4_950),
      xdc('TIPUpgradePenalty', 5_400),
      eth('Prague', 6_300, 'Pectra'),
      eth('Osaka', 6_750, 'Fusaka'),
      eth('Amsterdam', 50_400, 'Glamsterdam', 'EIP-7928 block-level access lists on (go-ethereum#1653)'),
    ],
  },
  {
    chainId: 20199,
    label: 'PQ Devnet 20199',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150 / EIP-155 / EIP-158', 2, undefined, 'EIP-150 at 2; EIP-155/158 at 3'),
      eth('Byzantium', 4),
      xdc('TIPSigning', 450),
      xdc('TIPRandomize', 900),
      xdc('TIPIncreaseMasternodes', 1_350),
      xdc('PQ key registry deployed', 1_350, 'ML-DSA key registry system contract at 0x…5051 (2 epochs before the PQ fork)'),
      xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 1_800),
      eth('Constantinople / Petersburg / Istanbul', 1_800, undefined, 'PQ key registration opens here (registry uses SHR)'),
      eth('Berlin / London / Paris / Shanghai', 2_250, undefined, 'Paris is a marker only'),
      xdc('XDPoS V2 switch', 2_700),
      xdc('Gas50x', 2_700),
      xdc('TIPXDCXMinerDisable', 2_700),
      xdc('TIPXDCXReceiverDisable', 2_925),
      eth('EIP-1559 fee market', 3_150),
      xdc('Gas2500x', 3_150),
      xdc('PQ consensus (ML-DSA votes / QC / TC)', 3_150, 'Gap block; masternodes without a registered PQ key are dropped from the next epoch'),
      eth('Cancun', 3_600, 'Dencun'),
      xdc('DynamicGasLimit / TIPUpgradeReward / TIPUpgradePenalty', 4_050),
      eth('Prague', 4_500, 'Pectra'),
      eth('Osaka', 4_950, 'Fusaka'),
      eth('Amsterdam', 5_400, 'Glamsterdam'),
    ],
  },
];

export type UpgradeStatus = 'active' | 'scheduled' | 'not-scheduled' | 'unknown';

/** Status of an upgrade given the chain tip (null tip = not known). */
export function upgradeStatus(block: number | null, tip: number | null): UpgradeStatus {
  if (block === null) return 'not-scheduled';
  if (tip === null) return 'unknown';
  return tip >= block ? 'active' : 'scheduled';
}

/**
 * Built-in (curated) schedule only. Server code should use
 * resolveNetworkSchedule() (lib/network-schedules.ts), which also covers
 * chains with an uploaded genesis.
 */
export function getNetworkSchedule(chainId: number): NetworkSchedule | undefined {
  const s = NETWORK_UPGRADES.find((n) => n.chainId === chainId);
  return s ? { ...s, source: 'builtin' } : undefined;
}

/** Default XDPoS block period (seconds). */
export const DEFAULT_AVG_BLOCK_TIME_SECONDS = 2;

export interface UpgradeEta {
  blocksRemaining: number;
  etaSeconds: number;
}

/**
 * Time until `activationBlock` from the chain head and average block time.
 * null when the upgrade is unscheduled, already activated, or an input is not a
 * usable number (never a made-up ETA).
 */
export function computeUpgradeEta(
  headHeight: number,
  avgBlockTimeSeconds: number,
  activationBlock: number | null
): UpgradeEta | null {
  if (activationBlock === null) return null;
  if (![headHeight, avgBlockTimeSeconds, activationBlock].every(Number.isFinite)) return null;
  if (avgBlockTimeSeconds <= 0 || headHeight < 0) return null;
  const blocksRemaining = activationBlock - headHeight;
  if (blocksRemaining <= 0) return null;
  return { blocksRemaining, etaSeconds: Math.round(blocksRemaining * avgBlockTimeSeconds) };
}

export interface ForkStatus {
  chainId: number;
  label: string;
  tip: number | null;
  /** Latest upgrade whose block <= tip (ties: the last listed). null when tip unknown or none active. */
  active: NetworkUpgrade | null;
  /** Earliest scheduled upgrade with block > tip. */
  next: NetworkUpgrade | null;
  /** Activation block of the "Amsterdam" upgrade (EIP-7928 BAL), or null. */
  amsterdamBlock: number | null;
}

/** Active + next fork for a chain at `tip` (#1192 G2). undefined for chains without a built-in schedule. */
export function forkStatus(chainId: number, tip: number | null): ForkStatus | undefined {
  const s = getNetworkSchedule(chainId);
  return s ? forkStatusOf(s, tip) : undefined;
}

/** Active + next fork of any schedule (built-in or genesis-derived, #1266) at `tip`. */
export function forkStatusOf(s: NetworkSchedule, tip: number | null): ForkStatus {
  let active: NetworkUpgrade | null = null;
  let next: NetworkUpgrade | null = null;
  if (tip !== null) {
    for (const u of s.upgrades) {
      if (u.block === null) continue;
      if (u.block <= tip) {
        if (!active || u.block >= (active.block as number)) active = u;
      } else if (!next || u.block < (next.block as number)) next = u;
    }
  }
  const amsterdamBlock = s.upgrades.find((u) => u.name === 'Amsterdam')?.block ?? null;
  return { chainId: s.chainId, label: s.label, tip, active, next, amsterdamBlock };
}
