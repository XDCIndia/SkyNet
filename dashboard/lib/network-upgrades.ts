/**
 * Network upgrade (hard fork) schedule per XDC network.
 *
 * XDC activates every fork by BLOCK NUMBER. Sources, read 2026-10-19:
 *   - Chains 50 / 51 / 551 / 5551: XDCIndia/go-ethereum `params/config.go`
 *     (XDC*ChainConfig) and `consensus/XDPoS/network_constants.go`.
 * Update this file when a fork block changes on go-ethereum main.
 */

export type UpgradeKind = 'ethereum' | 'xdc';

export interface NetworkUpgrade {
  /** Execution-layer fork name, e.g. "Amsterdam". */
  name: string;
  /** Ethereum's combined (EL+CL) upgrade name, e.g. "Glamsterdam". */
  alias?: string;
  kind: UpgradeKind;
  /** Activation block; null = not scheduled on this network. */
  block: number | null;
  note?: string;
  /** Post-quantum row (PQ precompiles / hybrid PQ consensus). */
  pq?: boolean;
}

export interface NetworkSchedule {
  chainId: number;
  label: string;
  upgrades: NetworkUpgrade[];
  /** True when no entry of its own exists and the "latest private" profile is shown. */
  isDefault?: boolean;
}

const eth = (name: string, block: number | null, alias?: string, note?: string): NetworkUpgrade => ({
  name, alias, kind: 'ethereum', block, note,
});
const xdc = (name: string, block: number | null, note?: string): NetworkUpgrade => ({
  name, kind: 'xdc', block, note,
});

/**
 * Default "latest private" profile (#1269): every fork in XDC mainnet order
 * inside the first three epochs (epoch 900, gap 450 -> nothing on 450/1350/2250),
 * PQ precompiles at 1,800, hybrid PQ consensus at 2,700.
 */
const pq = (u: NetworkUpgrade): NetworkUpgrade => ({ ...u, pq: true });
export const LATEST_PRIVATE: NetworkUpgrade[] = [
  eth('Homestead', 1),
  eth('EIP-150', 2),
  eth('EIP-155 / EIP-158', 3),
  eth('Byzantium', 4),
  xdc('TIPSigning', 100),
  xdc('TIPRandomize', 200),
  xdc('TIPIncreaseMasternodes', 300),
  xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 400),
  eth('Petersburg / Istanbul', 400, undefined, 'Activated with TIPXDCXCancellationFee'),
  eth('Constantinople / Berlin / London / Paris / Shanghai', 600, undefined, 'Paris is a marker only'),
  xdc('XDPoS V2 switch', 900, 'End of the first epoch; V1 before'),
  xdc('Gas50x', 900),
  xdc('TIPXDCXMinerDisable', 900),
  xdc('TIPXDCXReceiverDisable', 1_000),
  eth('EIP-1559 fee market', 1_100),
  eth('Cancun', 1_200, 'Dencun'),
  xdc('DynamicGasLimit', 1_400),
  xdc('Gas2500x', 1_400),
  xdc('TIPUpgradeReward / TIPUpgradePenalty', 1_400),
  eth('Prague', 1_500, 'Pectra'),
  eth('Osaka', 1_650, 'Fusaka'),
  eth('Amsterdam', 1_750, 'Glamsterdam'),
  pq(xdc('PQ verify precompiles (ML-DSA-65, SLH-DSA)', 1_800, 'FIPS 204 / FIPS 205')),
  xdc('TIPProportionalReward', 1_900),
  pq(xdc('Hybrid PQ consensus (ECDSA + ML-DSA-65)', 2_700, 'FIPS 204; on an epoch boundary')),
];

/**
 * Layered leanXMSS networks 20236 / 20239 (XDPoSChain, epoch 900 / gap 450). One fork table, read from their
 * genesis configs; they differ in committee size and in the backup key.
 */
const layeredNet = (chainId: number, validators: number, backupKey: boolean): NetworkSchedule => ({
  chainId,
  label: `Layered leanXMSS ${chainId} (${validators} validators)`,
  upgrades: [
    eth('Homestead', 1),
    xdc('TIP2019', 1),
    eth('EIP-150', 2),
    eth('EIP-155 / EIP-158', 3),
    eth('Byzantium', 4),
    xdc('TIPSigning', 50),
    xdc('TIPRandomize', 100),
    xdc('TIPIncreaseMasternodes', 150),
    xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 200),
    eth('Constantinople / Petersburg / Istanbul', 200),
    eth('Berlin / London / Paris / Shanghai', 250, undefined, 'Paris is a marker only'),
    xdc('Gas50x', 300),
    xdc('TIPXDCXMinerDisable', 300),
    xdc('TIPXDCXReceiverDisable', 325),
    eth('EIP-1559 fee market', 350),
    eth('Cancun', 400, 'Dencun'),
    pq(xdc('PQ key registry', 450, `Contract at 0x…5051; validators register a leanXMSS key${backupKey ? ' and a backup key' : ''}`)),
    xdc('XDPoS V2 switch', 900, 'Plain ECDSA votes, timeouts and seals'),
    pq(xdc('Layered leanXMSS votes, QCs and timeout certificates', 2_700,
      'Replaces ECDSA in consensus messages from the first epoch switch after pqConsensusBlock 2,250. Epochs count V2 rounds, so timed-out rounds move it a few blocks earlier')),
    pq(xdc('Layered leanXMSS block seals + signature pruning', 3_600,
      'One leanVM proof per 100 blocks goes on chain; nodes may then delete the signatures it covers')),
    eth('Prague', null, 'Pectra'),
    eth('Osaka', null, 'Fusaka'),
    eth('Amsterdam', null, 'Glamsterdam'),
  ],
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
  // Chain 20250: the xpq local PQ devnet (XDCIndia/XDC-PQ-devnet networks/local). Blocks read
  // from its genesis config; pqQCPruneBlock 16200 was added by re-running init on the live chain.
  {
    chainId: 20250,
    label: 'PQ devnet 20250 (xpq local)',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150', 2),
      eth('EIP-155 / EIP-158', 3),
      eth('Byzantium', 4),
      pq(xdc('PQ accounts (ML-DSA transactions + verify precompiles)', 1,
        'Transaction type 0x50 signed with ML-DSA-44 from PQ addresses; verify precompiles 0x…0120 (ML-DSA-44), 0x…0113 (ML-DSA-65), 0x…0115 (SLH-DSA)')),
      xdc('TIPSigning', 450),
      xdc('TIPRandomize', 900),
      xdc('TIPIncreaseMasternodes', 1_350),
      xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 1_800),
      eth('Constantinople / Petersburg / Istanbul', 1_800),
      eth('Berlin / London / Paris / Shanghai', 2_250, undefined, 'Paris is a marker only'),
      xdc('XDPoS V2 switch', 2_700),
      xdc('Gas50x', 2_700),
      xdc('TIPXDCXMinerDisable', 2_700),
      xdc('TIPXDCXReceiverDisable', 2_925),
      eth('EIP-1559 fee market', 3_150),
      pq(xdc('PQ consensus (ML-DSA votes / QC / TC)', 3_150, 'ML-DSA-44 (FIPS 204) replaces ECDSA in votes, QCs and timeout certificates')),
      eth('Cancun', 3_600, 'Dencun'),
      pq(xdc('PQ QC signature pruning', 16_200,
        'QCs carry SigRoot and the block hash leaves out QC signatures, so nodes run with --pq.qcprune can drop them after the retain window (1,800 blocks on 20250; n1 stays archive)')),
      eth('Prague', null, 'Pectra'),
      eth('Osaka', null, 'Fusaka'),
      eth('Amsterdam', null, 'Glamsterdam'),
    ],
  },
  // QNet 5051 after the 20 Dec 2026 reset (xOneSH/xOneRS#6423): genesis 0x71de9583…fe8a,
  // epoch 900 / gap 450. Blocks read from the deployed genesis config and fork table.
  {
    chainId: 5051,
    label: 'XDC QNet 5051 (PQ devnet)',
    upgrades: [
      eth('Homestead', 1),
      xdc('TIP2019 / DynamicGasLimit', 1, 'Gas limit climbs toward 420,000,000'),
      eth('Bogota', 1, undefined, 'By time: bogotaTime is genesis + 10,800 s, already passed at block 1'),
      eth('EIP-150', 2),
      eth('EIP-155 / EIP-158', 3),
      eth('Byzantium', 4),
      xdc('TIPSigning', 100),
      xdc('TIPRandomize', 200),
      xdc('TIPIncreaseMasternodes', 300),
      xdc('Denylist / NoHalvingMNReward / XDCX / Lending / CancellationFee / TRC21Fee', 400),
      eth('Petersburg / Istanbul', 400, undefined, 'Activated with TIPXDCXCancellationFee'),
      eth('Constantinople / Berlin / London / Paris / Shanghai', 600, undefined, 'Paris is a marker only'),
      xdc('XDPoS V2 switch', 900, 'End of the first epoch; V1 before'),
      xdc('Gas50x', 900),
      xdc('TIPXDCXMinerDisable', 900),
      xdc('TIPXDCXReceiverDisable', 1_350),
      eth('EIP-1559 fee market', 1_800),
      eth('Cancun', 1_800, 'Dencun'),
      xdc('Gas2500x', 2_700, 'Base fee 625 gwei'),
      xdc('TIPFixedReward / TIPUpgradePenalty', 2_700, 'Apothem tiered rewards (63.4196 / 50.7357 / 25.3678)'),
      eth('Prague', 2_700, 'Pectra'),
      xdc('TIPProportionalReward', 3_150),
      eth('Osaka', 3_600, 'Fusaka'),
      eth('Amsterdam', 4_500, 'Glamsterdam'),
      pq(xdc('PQ verify precompiles + PQRegistry v2 + WP v0.5 Stage 1', 5_400,
        '0x0101 PQ_VERIFY (19 schemes), fixed 0x0026 / 0x0114, PQRegistry v2 at 0x…009b; frame fee burn')),
      pq(xdc('Hybrid PQ consensus + WP v0.5 Stage 2', 6_300, 'Equivocation policy: exclude')),
      pq(xdc('WP v0.5 Stage 3 (ECDSA freeze)', 7_200)),
      pq(xdc('WP v0.5 Stage 4 (pure PQ consensus)', 8_100)),
      pq(xdc('PQ transaction type', null, 'Not enabled: user transactions stay ECDSA')),
    ],
  },
  layeredNet(20236, 5, true),
  layeredNet(20239, 108, false),
  // Private shadow fork of Apothem (network id 177777, EVM chain id 51): real Apothem history up to the fork,
  // then four test validators. Blocks read from its genesis config; the two vote rows are the observed blocks.
  // The first chain here that turns PQ off again. PQ row names avoid "consensus" on purpose: pq-progress.ts
  // would otherwise keep reporting PQ consensus as live after the revert.
  {
    chainId: 177777,
    label: 'Apothem shadow fork 177777 (PQ, then reverted)',
    upgrades: [
      eth('Homestead', 1),
      eth('EIP-150 / EIP-155 / EIP-158', 2, undefined, 'EIP-150 at 2; EIP-155/158 at 3'),
      eth('Byzantium', 4),
      xdc('TIPSigning', 3_000_000),
      xdc('TIPRandomize', 3_464_000),
      xdc('TIPIncreaseMasternodes', 5_000_000),
      xdc('TIPXDCX / Lending / CancellationFee / TRC21Fee / NoHalvingMNReward', 23_779_191),
      eth('Constantinople / Petersburg / Istanbul', 23_779_191),
      xdc('XDPoS V2 switch', 56_828_700),
      xdc('Gas50x', 56_828_700),
      eth('Berlin / London / Paris / Shanghai', 61_290_000, undefined, 'Paris is a marker only'),
      xdc('TIPXDCXMinerDisable', 61_290_000),
      xdc('TIPXDCXReceiverDisable', 66_825_000),
      eth('EIP-1559 fee market', 71_550_000),
      eth('Cancun', 71_551_800, 'Dencun'),
      xdc('TIPUpgradePenalty / TIPFixedReward', 83_600_000),
      xdc('Gas2500x', 83_600_000),
      xdc('DynamicGasLimit', 83_600_000),
      eth('Prague', 84_333_000, 'Pectra'),
      xdc('TIPProportionalReward', 84_733_000),
      eth('Osaka', 86_990_625, 'Fusaka', 'The shadow fork starts at about 86,990,595'),
      pq(xdc('PQ key registry', 86_991_750, 'Contract at 0x…5051; validators register a leanXMSS key')),
      pq(xdc('Layered leanXMSS votes, QCs and timeout certificates', 86_994_184,
        'First epoch switch after pqConsensusBlock 86,993,550')),
      pq(xdc('Layered leanXMSS block seals', 86_994_900)),
      pq(xdc('PQ transactions and verify precompiles', 86_995_215)),
      pq(xdc('PQ revert: block seals back to ECDSA', 87_009_750,
        'pqRevertBlock; PQ transactions and precompiles switch off at the same block')),
      pq(xdc('PQ revert: votes, QCs and timeout certificates back to ECDSA', 87_010_290,
        'First epoch switch after pqRevertBlock. The chain is not rolled back')),
      eth('Amsterdam', null, 'Glamsterdam'),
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

/** Never use the default: public XDC chains, and non-XDC chains (ethPandaOps pq-devnet-1/-2). */
const NO_DEFAULT_CHAIN_IDS = [50, 51, 701522068, 708091750];

/** Explicit entry if any; else "latest private" for a private chain (#1269). */
export function getNetworkSchedule(chainId: number): NetworkSchedule | undefined {
  const own = NETWORK_UPGRADES.find((n) => n.chainId === chainId);
  if (own || NO_DEFAULT_CHAIN_IDS.includes(chainId)) return own;
  return { chainId, label: 'Default: latest private', upgrades: LATEST_PRIVATE, isDefault: true };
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

/** Active + next fork for a chain at `tip` (#1192 G2). undefined for chains without a schedule. */
export function forkStatus(chainId: number, tip: number | null): ForkStatus | undefined {
  const s = getNetworkSchedule(chainId);
  if (!s) return undefined;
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
  // Default profile is not a verified genesis: it must not switch on BAL collection.
  const amsterdamBlock = s.isDefault ? null : s.upgrades.find((u) => u.name === 'Amsterdam')?.block ?? null;
  return { chainId, label: s.label, tip, active, next, amsterdamBlock };
}
