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

export interface ChainPqDecl {
  chainId: number;
  /** 'beacon' chains are measured over the beacon API; 'xdpos' have no measurer yet. */
  kind: 'beacon' | 'xdpos';
  rpcEnvKey?: string;
  beaconEnvKey?: string;
  /** XDPoS chains with an on-chain PQ role-key registry: validator_keys is measured over eth_getStorageAt. */
  keyRegistry?: KeyRegistryDecl;
  layers: Partial<Record<PqLayer, LayerDecl>>;
}

export const PQ_DECLARATIONS: Record<number, ChainPqDecl> = {
  708091750: {
    chainId: 708091750, kind: 'beacon',
    rpcEnvKey: 'PQ_DEVNET2_RPC_URL', beaconEnvKey: 'PQ_DEVNET2_BEACON_URL',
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
  585: { chainId: 585, kind: 'xdpos', layers: {} },
  20210: { chainId: 20210, kind: 'xdpos', layers: {} },
  // Per #1269: pqBlock 1801, pqConsensusBlock 2700 (genesis config), 4 genesis
  // validators with ML-DSA-65 role keys in the registry at 0x…5051. Measured over the public eth RPC.
  // The 1801 precompiles are a protocol verifier for contracts (PQ Tracker "Apps"),
  // not a PQ account/tx type: execution_transactions stays classical (the PQ tx type is not enabled).
  5051: {
    chainId: 5051, kind: 'xdpos',
    rpcEnvKey: 'XDC_QNET5051_RPC_URL',
    keyRegistry: {
      address: '0x0000000000000000000000000000000000005051', epochLength: 900,
      roles: ['Seal', 'Vote', 'Timeout', 'SignTx'], requiredRoles: ['Seal', 'Vote', 'Timeout'],
      algs: { 2: 'ml-dsa-65' },
    },
    layers: {
      validator_keys: { scheme: 'ml-dsa-65', scheduledAtBlock: 0, note: 'ML-DSA-65 role keys (Seal, Vote, Timeout) registered at genesis, enforced as hybrid from block 2700' },
      block_signature: { scheme: 'ml-dsa-65', scheduledAtBlock: 2700, note: 'hybrid ECDSA + ML-DSA-65 block seal' },
      attestation_aggregation: { scheme: 'ml-dsa-65', scheduledAtBlock: 2701, note: 'hybrid ECDSA + ML-DSA-65 QC signatures (QC in extraData); first hybrid QC in block 2701' },
      execution_transactions: { scheme: 'ecdsa', note: 'user transactions are ECDSA only; the PQ transaction type is not enabled' },
      contract_verifiers: { scheme: 'ml-dsa-65', scheduledAtBlock: 1801, note: 'ML-DSA-65 / SLH-DSA verify precompiles (FIPS 204 / 205)' },
      rpc_tls: { scheme: 'ml-kem', note: 'X25519MLKEM768 hybrid key exchange; certificates are classical' },
    },
  },
};

export const PQ_CHAIN_IDS: readonly number[] = Object.keys(PQ_DECLARATIONS).map(Number);
