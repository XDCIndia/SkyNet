/**
 * Declared PQ facts per chain (#1268). Kept out of lib/chains.ts on purpose.
 * Dependency-free (client-safe). Env lookups live in pq-status.ts.
 * Everything here is "declared", never "measured".
 */
export type PqLayer =
  | 'block_signature' | 'validator_keys' | 'attestation_aggregation'
  | 'execution_transactions' | 'contract_verifiers' | 'p2p_handshake' | 'rpc_tls';

export const PQ_LAYERS: readonly PqLayer[] = [
  'block_signature', 'validator_keys', 'attestation_aggregation',
  'execution_transactions', 'contract_verifiers', 'p2p_handshake', 'rpc_tls',
];

export interface LayerDecl {
  scheme: string; // key of SCHEMES
  /** True only when a human verified params + hash against the standard. */
  paramCheckPassed?: boolean;
  /** Scheme is known to use parameters or a hash the standard does not approve. */
  nonStandard?: boolean;
  scheduledAtBlock?: number;
  note?: string;
}

import type { KeyRegistryDecl } from './pq-key-registry';

/** A verify precompile SkyNet can probe with eth_call: a known-answer vector (valid, then tampered). */
export interface VerifyPrecompileDecl {
  /** 20-byte precompile address. */
  address: string;
  /** Key into PRECOMPILE_VECTORS (lib/pq-precompile-vectors.ts). */
  vector: string;
  label: string;
}

export interface ChainPqDecl {
  chainId: number;
  /** 'beacon' chains are measured over the beacon API; 'xdpos' have no measurer yet. */
  kind: 'beacon' | 'xdpos';
  rpcEnvKey?: string;
  beaconEnvKey?: string;
  /** XDPoS chains with an on-chain PQ role-key registry: validator_keys is measured over eth_getStorageAt. */
  keyRegistry?: KeyRegistryDecl;
  /** Verify precompiles: contract_verifiers is measured by eth_call of a valid and a tampered vector. */
  verifyPrecompiles?: VerifyPrecompileDecl[];
  /** rpc_tls is measured by the active TLS probe (pq-probe-worker.ts); pq-status reads its latest stored result. */
  tlsProbe?: boolean;
  /** Declared activation heights shown as the panel's "Fork spec" on chains with no beacon spec (checked against `layers` in tests). */
  forkSpec?: Record<string, string>;
  /** Declared network facts that are not a layer (transport, signature layout, validator count): shown verbatim, never measured. The spec link comes from the chain registry (`specUrl`). */
  declared?: Record<string, string>;
  layers: Partial<Record<PqLayer, LayerDecl>>;
}

export const PQ_DECLARATIONS: Record<number, ChainPqDecl> = {
  708091750: {
    chainId: 708091750, kind: 'beacon',
    rpcEnvKey: 'PQ_DEVNET2_RPC_URL', beaconEnvKey: 'PQ_DEVNET2_BEACON_URL',
    // pq-devnet-4 (#1327), as published in the ethPandaOps spec.
    declared: {
      Transport: 'WOOF announce-and-pull (PUSH_PHASE=0ms, REQUEST_DELAY=0ms)',
      Signatures: 'two-layer leanXMSS',
      Validators: '65,536',
    },
    layers: {
      block_signature: { scheme: 'hash-based-lean-unconfirmed' },
      validator_keys: { scheme: 'hash-based-lean-unconfirmed' },
      attestation_aggregation: { scheme: 'hash-based-lean-unconfirmed', note: 'WHIR aggregate proof' },
    },
  },
  // ethPandaOps pq-devnet-1 (same Lighthouse PQ build family as -2; scheme unconfirmed).
  701522068: {
    chainId: 701522068, kind: 'beacon',
    rpcEnvKey: 'PQ_DEVNET1_RPC_URL', beaconEnvKey: 'PQ_DEVNET1_BEACON_URL',
    layers: {
      block_signature: { scheme: 'hash-based-lean-unconfirmed' },
      validator_keys: { scheme: 'hash-based-lean-unconfirmed' },
      attestation_aggregation: { scheme: 'hash-based-lean-unconfirmed', note: 'WHIR aggregate proof' },
    },
  },
  // Other PQ devnets reporting to SkyNet: no endpoint configured, nothing declared.
  20199: { chainId: 20199, kind: 'xdpos', layers: {} },
  20200: { chainId: 20200, kind: 'xdpos', layers: {} },
  5052: { chainId: 5052, kind: 'xdpos', layers: {} },
  5053: { chainId: 5053, kind: 'xdpos', layers: {} },
  // QNet 5061: ECDSA + Falcon-1024 hybrid (FN-DSA-1024, FIPS 206 draft). Declared from the genesis profile
  // (xonePqProfileLab pair ecdsa+falcon1024); no endpoint is configured, so nothing here is measured.
  5061: {
    chainId: 5061, kind: 'xdpos',
    declared: {
      Signatures: 'ECDSA + Falcon-1024 hybrid (lattice, stateless); signature 1,280 B, public key 1,793 B',
      Validators: '4',
    },
    layers: {
      validator_keys: { scheme: 'fn-dsa-1024', scheduledAtBlock: 0, note: 'Falcon-1024 keys with proof of possession in the genesis profile' },
      block_signature: { scheme: 'fn-dsa-1024', scheduledAtBlock: 901, note: 'hybrid ECDSA + Falcon-1024 seals from XDPoS V2 block 901 (switch block 900)' },
      attestation_aggregation: { scheme: 'fn-dsa-1024', scheduledAtBlock: 901, note: 'hybrid ECDSA + Falcon-1024 votes and timeouts; QC carried in the header extra' },
      execution_transactions: { scheme: 'ecdsa', note: 'accounts stay ECDSA' },
    },
  },
  585: { chainId: 585, kind: 'xdpos', layers: {} },
  20210: { chainId: 20210, kind: 'xdpos', layers: {} },
  // 20 Dec 2026 reset (xOneSH/xOneRS#6423): pqBlock 5400, pqConsensusBlock 6300 (genesis config). Before the reset (#1269): 1801 / 2700. 4 genesis
  // validators with ML-DSA-65 role keys in the registry at 0x…5051. Measured over the public eth RPC.
  // The 5400 precompiles are a protocol verifier for contracts (PQ Tracker "Apps"),
  // not a PQ account/tx type: execution_transactions stays classical (the PQ tx type is not enabled).
  5051: {
    chainId: 5051, kind: 'xdpos',
    rpcEnvKey: 'XDC_QNET5051_RPC_URL',
    tlsProbe: true,
    keyRegistry: {
      address: '0x0000000000000000000000000000000000005051', epochLength: 900,
      roles: ['Seal', 'Vote', 'Timeout', 'SignTx'], requiredRoles: ['Seal', 'Vote', 'Timeout'],
      algs: { 2: 'ml-dsa-65' },
    },
    forkSpec: { PQ_PRECOMPILE_BLOCK: '5400', PQ_SEAL_HYBRID_BLOCK: '6300', PQ_QC_HYBRID_BLOCK: '6301', EPOCH_LENGTH: '900' },
    verifyPrecompiles: [
      { address: '0x0000000000000000000000000000000000000113', vector: 'ml-dsa-65', label: 'ML-DSA-65' },
      { address: '0x0000000000000000000000000000000000000115', vector: 'slh-dsa-sha2-128s', label: 'SLH-DSA-SHA2-128s' },
    ],
    layers: {
      validator_keys: { scheme: 'ml-dsa-65', scheduledAtBlock: 0, note: 'ML-DSA-65 role keys (Seal, Vote, Timeout) registered at genesis, enforced as hybrid from block 6300' },
      block_signature: { scheme: 'ml-dsa-65', scheduledAtBlock: 6300, note: 'hybrid ECDSA + ML-DSA-65 block seal' },
      attestation_aggregation: { scheme: 'ml-dsa-65', scheduledAtBlock: 6301, note: 'hybrid ECDSA + ML-DSA-65 QC signatures (QC in extraData); first hybrid QC in block 6301' },
      execution_transactions: { scheme: 'ecdsa', note: 'user transactions are ECDSA only; the PQ transaction type is not enabled' },
      contract_verifiers: { scheme: 'ml-dsa-65', scheduledAtBlock: 5400, note: 'ML-DSA-65 / SLH-DSA verify precompiles (FIPS 204 / 205)' },
      // Declared from the network configuration (node start flags). A PQ handshake cannot be observed over the public RPC.
      // The validators are strict; the public RPC node runs `on` (hybrid preferred, classical peers still accepted).
      p2p_handshake: { scheme: 'ml-kem', note: 'the validators start with --rlpx.pq strict (hybrid X25519MLKEM768 RLPx handshake only, no classical fallback); the public RPC node starts with --rlpx.pq on (hybrid preferred, classical fallback allowed) (node start flags, checked 9 Dec 2026); SkyNet cannot observe the peer handshake' },
      // The public RPC endpoint's TLS is terminated by a reverse proxy; the node itself serves plain HTTP on its loopback interface. Measured by the rpc_tls probe.
      rpc_tls: { scheme: 'ml-kem', note: 'public RPC endpoint: hybrid key exchange (group X25519MLKEM768) with classical certificates; TLS is terminated by a reverse proxy (proxy-terminated), the node serves plain HTTP on loopback and the CDN-to-origin leg is not observable' },
    },
  },
};

export const PQ_CHAIN_IDS: readonly number[] = Object.keys(PQ_DECLARATIONS).map(Number);
