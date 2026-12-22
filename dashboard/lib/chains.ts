/**
 * Chain configuration registry (#495).
 *
 * Single source of truth for per-chain parameters that used to be hardcoded
 * in lib/consensus.ts (epoch length, quorum), lib/rpc.ts (RPC env keys) and
 * the stats NetworkSelector (display labels).
 *
 * This module is intentionally dependency-free (no env/db imports) so it can
 * be imported from both server code and client components.
 *
 * There is NO allowlist: unknown chain ids fall back to sane XDPoS defaults
 * via getChainConfig() — the same precedent as NetworkSelector, which renders
 * `Network <id>` for chains it does not know.
 */

export interface ChainFeatures {
  /** XDPoS 2.0 consensus RPCs (XDPoS_getQC, XDPoS_getMasternodesByNumber, …). */
  xdpos: boolean;
  /** Masternode / standby / penalty set tracking. */
  masternodes: boolean;
  /** A public block explorer is available for address/tx links. */
  explorer: boolean;
}

export interface ChainConfig {
  chainId: number;
  /** Short network key used in ?network= params and node-reported strings. */
  network: string;
  /** Human display label (UI). */
  name: string;
  /** Native currency symbol (UI). Defaults to 'XDC' — every chain in this
   *  fleet is an XDC-family chain; there is no evidence any is not. */
  symbol: string;
  /**
   * Name of the env var holding the primary RPC URL for this chain
   * ('' when no env-configured endpoint is known — callers fall back).
   */
  rpcEnvKey: string;
  /** #1267: env var holding the beacon (CL) API base URL; absent = no CL size. */
  beaconEnvKey?: string;
  /** Blocks per XDPoS epoch (gap-block / checkpoint cadence). */
  epochLength: number;
  /** Minimum QC signatures for a valid quorum (2/3 of masternodeCount + 1). */
  quorum: number;
  /** Full masternode set size. */
  masternodeCount: number;
  /** Block explorer base URL, or null when none is known. */
  explorerBaseUrl: string | null;
  /**
   * Whether epochLength/quorum/masternodeCount are confirmed canonical for
   * THIS chain — as opposed to a REGISTRY entry existing but its numbers
   * having been inherited from another chain (mainnet) and never checked
   * (#913 phase 2 adversarial pass finding: chain 34093 rendered "Registry",
   * which reads as verified, for values that were actually an unconfirmed
   * copy of mainnet's).
   *
   * Defaults to false/absent — a chain must be verified by an explicit `true`
   * here, never inferred (e.g. never inferred by comparing a chain's values
   * to mainnet's: that heuristic would silently flip to "verified" the day
   * someone legitimately sets another chain's real epochLength to 900).
   * A human asserting this field is what keeps the default honest.
   *
   * See lib/xdpos-panel.ts's chainParamSource() for the resulting 3-state
   * label surfaced to the UI: 'registry_verified' | 'registry_unverified' |
   * 'assumed_default'.
   */
  constantsVerified?: boolean;
  /**
   * #1327: declared genesis block hash. Chains that reuse a chain id across
   * devnet generations (ethPandaOps pq-devnet-N) declare it so nodes/blocks
   * from an older genesis can be told apart. Presence of this field (with
   * `referenceRpcUrl`) turns on the genesis classifier and the indexer's
   * genesis guard.
   */
  genesisHash?: string;
  /** #1327: genesis timestamp (unix seconds). Rows older than this belong to a previous genesis. */
  genesisTimestamp?: number;
  /** #1327: public reference EL RPC; used to classify nodes and as the RPC when `rpcEnvKey`'s env var is unset. */
  referenceRpcUrl?: string;
  /** #1327: canonical spec / network notes link (declared, shown in the PQ panel). */
  specUrl?: string;
  features: ChainFeatures;
  /**
   * #1192: poll XDPoS_getMasternodesByNumber("latest") over this chain's own
   * RPC into skynet.masternode_snapshots (chain_id-keyed). Chain 50 is not
   * flagged: the Validator-contract collector already covers it. Off unless
   * set, and a no-op without a configured RPC endpoint.
   */
  masternodeSnapshotRpc?: boolean;
  /**
   * Persist every block to skynet.stats_blocks (+ block_propagation). Those
   * rows feed the history-only analytics: fork detection, sealing-
   * accountability, benchmarks/TPS-over-time, chain-tip-age, reward
   * statements. Default FALSE — a chain with persistBlocks off writes NO
   * per-block rows at all: its live block-per-node still flows from the
   * upserted skynet.nodes row, and its recent-blocks ticker + mini charts are
   * served from an in-memory ring buffer in the ws-server (fed by
   * pg_notify('stats_block_live', …)). Opt in only for chains whose history
   * analytics you actually need. See upsertEthstatsNode (lib/ethstats-ingest.ts)
   * and the liveBlocksByChain ring in ws-server.ts.
   */
  persistBlocks?: boolean;
  /**
   * Presentation-only pin (#826): featured/pinned ordering and default
   * selection in UI pickers. NEVER a gate — a chain with favourite=false is
   * still admitted, filtered, indexed and rendered identically; it only
   * sorts after the favourites and gets plainer default branding when no
   * further metadata is known.
   */
  favourite: boolean;
}

/** Chain used whenever the caller does not (or cannot) specify one. */
export const DEFAULT_CHAIN_ID = 50;

/** XDC networks offered as the Observatory's network tabs (#1292), in display order. */
export const NETWORK_TAB_CHAIN_IDS: readonly number[] = [50, 51, 5051];

const REGISTRY: Record<number, ChainConfig> = {
  50: {
    chainId: 50,
    network: 'mainnet',
    name: 'XDC Mainnet',
    symbol: 'XDC',
    rpcEnvKey: 'XDC_RPC_URL',
    epochLength: 900,
    quorum: 73, // 2/3 of 108 masternodes
    masternodeCount: 108,
    explorerBaseUrl: 'https://xdcscan.com',
    // Live-verified 2026-07-31 via XDPoS_getMasternodesByNumber("latest")
    // against XDC_RPC_URL: MasternodesLen 108 at block 105,553,424 — matches
    // exactly. These are canonical for mainnet.
    constantsVerified: true,
    features: { xdpos: true, masternodes: true, explorer: true },
    // Public flagship chains: keep per-block history for forks/sealing/
    // benchmarks. Test/private chains below leave this off (memory-only).
    persistBlocks: true,
    favourite: true,
  },
  51: {
    chainId: 51,
    network: 'apothem',
    name: 'XDC Apothem',
    symbol: 'TXDC',
    rpcEnvKey: 'XDC_APOTHEM_RPC_URL',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: 'https://explorer.apothem.network',
    // NOT verified, despite Apothem being a real public XDC network (unlike
    // 5151/34093 below). Live-checked 2026-07-31 via
    // XDPoS_getMasternodesByNumber("latest") against XDC_APOTHEM_RPC_URL:
    // the actual set at block 84,904,664 was MasternodesLen 25 /
    // StandbynodesLen 7 / PenaltyLen 17 (49 total) — nowhere near this
    // entry's masternodeCount of 108, so 73/108 here is mainnet's numbers
    // copied in, not Apothem's own canonical values. Leave `constantsVerified`
    // absent until the real per-chain epochLength/quorum/masternodeCount are
    // measured and this entry is corrected to match.
    features: { xdpos: true, masternodes: true, explorer: true },
    persistBlocks: true,
    favourite: true,
  },
  5151: {
    chainId: 5151,
    network: 'devnet',
    name: 'XDC Devnet',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: null,
    // Not verified — see the `constantsVerified` field doc comment and the
    // 34093 entry below: no rpcEnvKey means no configured endpoint exists to
    // check these against, so these remain mainnet's numbers copied in.
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  // XDC QNet devnet 5051 (XDPoS V2, PQ hybrid QC from block 2700). 4 genesis
  // masternodes, epoch 900 (genesis config). Needs a registry entry so that
  // /api/v1/chain/blocks and /block accept the id and the indexer follows it.
  5051: {
    chainId: 5051,
    network: 'chain-5051',
    name: 'XDC QNet 5051',
    symbol: 'XDC',
    rpcEnvKey: 'XDC_QNET5051_RPC_URL',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  // XDC xOne PQ devnets: 5052 = xone-rs pq-lab (95.217.56.168), 5053 = xone
  // pq-devnet N1 nodes; 5054/5055 are reserved (no nodes yet). No RPC known
  // (rpcEnvKey ''), constants not verified (constantsVerified absent).
  5052: {
    chainId: 5052,
    network: 'chain-5052',
    name: 'XDC QNet 5052',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  5053: {
    chainId: 5053,
    network: 'chain-5053',
    name: 'XDC QNet 5053',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  5054: {
    chainId: 5054,
    network: 'chain-5054',
    name: 'XDC QNet 5054',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  5055: {
    chainId: 5055,
    network: 'chain-5055',
    name: 'XDC QNet 5055',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: true,
  },
  // XDC QNet 5061: Falcon-1024 PQ lab (ECDSA + Falcon-1024 hybrid seals/votes/timeouts), 4 genesis
  // validators, epoch 900, XDPoS V2 switch block 900. No RPC env (public RPC not published), constants
  // not verified (constantsVerified absent). Not a favourite: sorts after the favourites.
  5061: {
    chainId: 5061,
    network: 'chain-5061',
    name: 'XDC QNet 5061',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: false,
  },
  // XDC QNet 5060: XDPoS (V1, V2 switch block 900, epoch 900) with leanXMSS hybrid seals/votes/timeouts
  // and the hegota-devnet-0 execution fork set (Prague 1500, Osaka 1650, Amsterdam 1750, Bogota by
  // time), 4 genesis validators. No RPC env (public RPC not published), constants not verified
  // (constantsVerified absent). Not a favourite: sorts after the favourites.
  5060: {
    chainId: 5060,
    network: 'chain-5060',
    name: 'XDC QNet 5060',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 3,
    masternodeCount: 4,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: false,
  },
  // XDC PQ mixed-client devnet 20200 (ML-DSA-44 votes/QC/TC from the gap
  // block 3150; XDC + oldxdc + geth masternodes). 6 masternodes, QC threshold
  // 5 of 6, epoch 900, 1 s blocks. persistBlocks so per-block TPS and
  // block_propagation (avg propagation) are recorded for this chain. No
  // public RPC (rpcEnvKey ''), constants not verified.
  20200: {
    chainId: 20200,
    network: 'chain-20200',
    name: 'XDC PQ Devnet 20200',
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 5,
    masternodeCount: 6,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    persistBlocks: true,
    favourite: false,
  },
  // #1267: ethPandaOps pq-devnet-2 (post-quantum devnet, Lighthouse CL + Reth EL).
  // Not XDPoS: epoch/quorum/masternode numbers below are placeholders from the
  // fallback defaults, never verified (constantsVerified absent).
  708091750: {
    chainId: 708091750,
    network: 'chain-708091750',
    name: 'Ethereum PQ DevNet 4',
    symbol: 'ETH',
    rpcEnvKey: 'PQ_DEVNET2_RPC_URL',
    beaconEnvKey: 'PQ_DEVNET2_BEACON_URL',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: null,
    // pq-devnet-4 reuses the chain id of devnet-2/3 with a new genesis (#1327).
    // Verified against the reference RPC 2026-12-13 (eth_chainId 0x2a349f66,
    // eth_getBlockByNumber(0).hash and .timestamp).
    genesisHash: '0xe14f9e0b953854b4045eed01a363df9e5a6e5a90542d634be4c7f74abb019f86',
    genesisTimestamp: 1797066000,
    referenceRpcUrl: 'https://rpc.pq-devnet-4.ethpandaops.io',
    specUrl: 'https://notes.ethereum.org/@ethpandaops/pq-devnet-4',
    features: { xdpos: false, masternodes: false, explorer: false },
    favourite: true,
  },
  // ethPandaOps pq-devnet-1. Not XDPoS: same placeholder caveat as 708091750.
  701522068: {
    chainId: 701522068,
    network: 'chain-701522068',
    name: 'PQ Devnet 1',
    symbol: 'ETH',
    rpcEnvKey: 'PQ_DEVNET1_RPC_URL',
    beaconEnvKey: 'PQ_DEVNET1_BEACON_URL',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: null,
    features: { xdpos: false, masternodes: false, explorer: false },
    favourite: true,
  },
  // ethPandaOps hegota-devnet-0 (Bogota EL + Heze CL, PQ readiness: EIP-8141 leanSPHINCS frame
  // transactions, EIP-7851, EIP-8151, EIP-8483). Not XDPoS: same placeholder caveat as 708091750.
  // Verified against the reference RPC 2026-12-14 (eth_chainId 0x2a0f1895,
  // eth_getBlockByNumber(0).hash and .timestamp 0x6b1fd0a4).
  705632405: {
    chainId: 705632405,
    network: 'chain-705632405',
    name: 'Ethereum Hegota Devnet 0',
    symbol: 'ETH',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: null,
    // Genesis 0x5007c225d6a8656c8d3e01ec3cfa9823490b8df1f5e3835999162d7bfc48a758 at 1797247140, reference
    // RPC https://rpc.hegota-devnet-0.ethpandaops.io. Not declared as genesisHash/referenceRpcUrl: the
    // chain id is not reused, so the genesis classifier stays on 708091750 only.
    specUrl: 'https://notes.ethereum.org/@ethpandaops/hegota-devnet-0',
    features: { xdpos: false, masternodes: false, explorer: false },
    favourite: false,
  },
};

/**
 * Fallback parameters for chains not in the registry. XDPoS defaults are the
 * safest guess for XDC-family chains; nothing here gates or rejects the
 * chain — it only supplies values so monitors keep working.
 */
function fallbackConfig(chainId: number): ChainConfig {
  return {
    chainId,
    network: `chain-${chainId}`,
    name: `Network ${chainId}`,
    symbol: 'XDC',
    rpcEnvKey: '',
    epochLength: 900,
    quorum: 73,
    masternodeCount: 108,
    explorerBaseUrl: null,
    features: { xdpos: true, masternodes: true, explorer: false },
    favourite: false,
  };
}

/**
 * Merge operator-supplied chains (#1136, loaded server-side by
 * lib/chains-custom.ts) into the registry. Additive only: a chain id that
 * already exists (built-in or earlier custom) is skipped and returned, never
 * overridden. Custom entries are always unverified and never favourites.
 */
export function registerCustomChains(entries: readonly ChainConfig[]): number[] {
  const skipped: number[] = [];
  for (const e of entries) {
    if (hasRegistryEntry(e.chainId)) {
      skipped.push(e.chainId);
      continue;
    }
    REGISTRY[e.chainId] = { ...e, constantsVerified: false, favourite: false };
  }
  return skipped;
}

/**
 * Config for a chain id. Never throws and never returns undefined — unknown
 * chains get fallback defaults (no allowlist).
 */
export function getChainConfig(chainId: number): ChainConfig {
  return REGISTRY[chainId] ?? fallbackConfig(chainId);
}

/**
 * Whether `chainId` has an explicit entry in this file's REGISTRY, as
 * opposed to falling back to fallbackConfig()'s guessed defaults (#913
 * phase 2 — the XDPoS panel must tell a user which of the two produced the
 * epochLength/quorum/masternodeCount it is showing).
 *
 * This is a narrower claim than "these numbers are independently verified
 * for this chain": every REGISTRY entry except 50 copies the mainnet
 * 900/73/108 constants verbatim, several never confirmed against the chain
 * they're attached to (see the 34093 entry's own comment — "no authoritative
 * … source found" — and the 51 entry's comment: a live check of Apothem's
 * own masternode set found 25 active/49 total, not 108). `hasRegistryEntry`
 * only tells a caller "this chain has a dedicated object in the registry
 * file", not "someone confirmed its real XDPoS parameters" — callers must
 * use `hasVerifiedConstants` (below) for that stronger claim, and must
 * never conflate the two in UI copy (#913 phase 2 adversarial finding).
 */
export function hasRegistryEntry(chainId: number): boolean {
  return Object.prototype.hasOwnProperty.call(REGISTRY, chainId);
}

/**
 * Whether `chainId`'s epochLength/quorum/masternodeCount are confirmed
 * canonical for that specific chain — REGISTRY's `constantsVerified: true`,
 * asserted explicitly per-entry, never inferred. False for any chain
 * without a REGISTRY entry at all (there's nothing to have verified) and
 * false for any REGISTRY entry that hasn't set the flag, which is most of
 * them today (see hasRegistryEntry's doc comment).
 */
export function hasVerifiedConstants(chainId: number): boolean {
  return REGISTRY[chainId]?.constantsVerified === true;
}

/**
 * Whether `chainId` has a dedicated RPC env var name configured at all
 * (`rpcEnvKey !== ''`) — today true only for 50 and 51. This is just the env
 * VAR NAME, never the resolved URL/value, so it is safe to call from client
 * components (e.g. to decide whether to show a "measuring live…" transitional
 * state) without leaking a secret or an RPC URL. The actual value lookup
 * (and the null-on-missing-endpoint behaviour) stays server-side in
 * lib/rpc.ts's chainSpecificRpcUrl() — this only mirrors its "does this
 * chain even have a configured key" half (#921).
 */
export function hasConfiguredRpcEnvKey(chainId: number): boolean {
  return getChainConfig(chainId).rpcEnvKey !== '';
}

/** All chains with explicit registry entries. */
export function listChains(): ChainConfig[] {
  return Object.values(REGISTRY);
}

/**
 * Chain ids pinned as favourites (#826): `50, 51, 5151, 34093` today.
 * Presentation only — pinned ordering and default selection. Never used to
 * gate ingestion, filtering or API access; a non-favourite chain id is
 * treated identically everywhere else in the app.
 */
export const FAVOURITE_CHAIN_IDS: readonly number[] = Object.values(REGISTRY)
  .filter((cfg) => cfg.favourite)
  .map((cfg) => cfg.chainId);

/** #1327: chains that declare a genesis hash (the genesis classifier / indexer guard apply to these only). */
export function listGenesisChains(): ChainConfig[] {
  return Object.values(REGISTRY).filter((c) => !!c.genesisHash);
}

/** All chain ids with an explicit registry entry — for jobs that iterate over known chains. */
export function listRegisteredChainIds(): number[] {
  return Object.keys(REGISTRY).map(Number);
}

/** Whether a chain id is a pinned favourite. Presentation only — see FAVOURITE_CHAIN_IDS. */
export function isFavouriteChain(chainId: number): boolean {
  return FAVOURITE_CHAIN_IDS.includes(chainId);
}

/**
 * Sort comparator: favourites first (by chain id ascending within that
 * group), then every other chain sorted after, also by chain id ascending.
 * Use to order any live chain-id list for UI display — it never removes a
 * chain, it only orders it.
 */
export function byFavouriteThenId(a: number, b: number): number {
  const af = isFavouriteChain(a) ? 0 : 1;
  const bf = isFavouriteChain(b) ? 0 : 1;
  if (af !== bf) return af - bf;
  return a - b;
}

/** Sort a list of live chain ids favourites-first, ascending id within each group. */
export function sortChainIdsByFavourite(chainIds: readonly number[]): number[] {
  return [...chainIds].sort(byFavouriteThenId);
}

/**
 * Map a human network name to a chain id.
 *
 * Returns undefined for unknown/unmappable networks — callers must treat
 * undefined as "chain unknown", never guess a default: stamping the wrong
 * chain is a correctness lie worse than NULL. Numeric strings parse through
 * so arbitrary chain ids keep working without registry entries.
 */
export function chainIdForNetworkName(
  network: string | null | undefined
): number | undefined {
  if (!network) return undefined;
  const n = network.trim().toLowerCase();
  for (const cfg of Object.values(REGISTRY)) {
    if (cfg.network === n) return cfg.chainId;
  }
  const id = parseInt(n, 10);
  return Number.isNaN(id) ? undefined : id;
}

/** Display label for a chain id — `Network <id>` for unknown chains. */
export function chainLabel(chainId: number): string {
  return getChainConfig(chainId).name;
}

/**
 * Chains retired from SkyNet's network lists. Registry entries are gone, but
 * nodes may still report these ids; selectors/chip lists filter them out.
 * Node DB rows are intentionally kept.
 */
export const HIDDEN_CHAIN_IDS: readonly number[] = [2030, 2040, 34093];

/** "<name> · <id>", without repeating the id when the name already has it ("XDC QNet 5052"). */
export function chainLabelWithId(chainId: number): string {
  const label = chainLabel(chainId);
  return new RegExp(`\\b${chainId}\\b`).test(label) ? label : `${label} · ${chainId}`;
}

/**
 * XDC QNet networks are served by the xOne RPC gateway at https://rpc.xone.sh/<chainId>
 * (one URL for every network, fails over between nodes). Used when a chain has no configured RPC,
 * so new QNet networks need no registry or env change.
 *
 * A chain counts as gateway-served if its id is in the fixed QNet range 5051-5099 (cheap fast path,
 * works even when the probe fails) OR the gateway answered eth_chainId with that id (probeGateway).
 * Public chains 50/51 are never routed through the gateway; they keep their configured RPCs.
 */
export const isQnetChainId = (chainId: number): boolean => chainId >= 5051 && chainId <= 5099;
const GATEWAY_EXCLUDED = new Set([50, 51]);
const PROBE_OK_TTL_MS = 60 * 60_000;
const PROBE_FAIL_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const probeCache = new Map<number, { ok: boolean; expires: number }>();
const probeInflight = new Map<number, Promise<boolean>>();

/** Does https://rpc.xone.sh/<id> answer eth_chainId with <id>? Cached (ok 1 h, fail 10 min); never throws. */
export function probeGateway(chainId: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (GATEWAY_EXCLUDED.has(chainId) || !Number.isInteger(chainId) || chainId <= 0) return Promise.resolve(false);
  const hit = probeCache.get(chainId);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.ok);
  const running = probeInflight.get(chainId);
  if (running) return running;
  const p = (async () => {
    let ok = false;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`https://rpc.xone.sh/${chainId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: ctl.signal,
      });
      const body: any = res.ok ? await res.json() : null;
      ok = typeof body?.result === 'string' && parseInt(body.result, 16) === chainId;
    } catch { /* timeout / network / bad JSON = not served */ } finally { clearTimeout(timer); }
    probeCache.set(chainId, { ok, expires: Date.now() + (ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS) });
    probeInflight.delete(chainId);
    return ok;
  })();
  probeInflight.set(chainId, p);
  return p;
}

/**
 * Synchronous: range OR last probe result. A missing/expired entry kicks off a background probe
 * (so a process that never runs the indexer, e.g. the ethstats server, still learns new chains).
 */
export function isGatewayChainId(chainId: number): boolean {
  if (isQnetChainId(chainId)) return true;
  if (GATEWAY_EXCLUDED.has(chainId)) return false;
  const hit = probeCache.get(chainId);
  if (!hit || hit.expires <= Date.now()) {
    if (typeof window === 'undefined') void probeGateway(chainId);
  }
  return hit?.ok === true;
}

/** Test hook. */
export function _resetGatewayProbeCache(): void {
  probeCache.clear();
  probeInflight.clear();
}

export function dynamicRpcUrl(chainId: number): string | null {
  return isGatewayChainId(chainId) ? `https://rpc.xone.sh/${chainId}` : null;
}

/**
 * A chain the public chain APIs accept: in the registry, or served by the xOne RPC gateway
 * (cached yes, else one probe). Lets gateway chains such as QNet 5150 use the block, tx and
 * PQ routes without a registry entry.
 */
export async function isKnownChainId(chainId: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (hasRegistryEntry(chainId) || isQnetChainId(chainId)) return true;
  return probeGateway(chainId, fetchImpl);
}
