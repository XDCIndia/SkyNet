import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';
import { chainSpecificRpcUrl, rpcUrlForChain } from '@/lib/rpc';
import { getChainConfig } from '@/lib/chains';

/**
 * Regression guard for the sync% defect found immediately after #826 shipped.
 *
 * #826 correctly rerouted per-chain block-height probes off the `network` name
 * string and onto `chain_id`. But it routed them through `rpcUrlForChain()`,
 * which falls back to `env.RPC_URL` — XDC MAINNET — for any chain lacking its
 * own `rpcEnvKey`. Only chains 50 and 51 have one, so every other live chain
 * asked MAINNET for its height and got ~105.4M back.
 *
 * Observed in production: chain 5151 (52 nodes, the largest chain in the fleet)
 * had a real tip of ~288,984 and was reported 0.27% synced — 288984/105433000 —
 * while its nodes were actually at the chain head. Chain 34093 reported 0.07%.
 *
 * The distinction these tests pin down: "give me some endpoint to talk to"
 * (rpcUrlForChain, fallback is fine) versus "what is THIS chain's height"
 * (chainSpecificRpcUrl, a fallback is a correctness bug).
 */
describe('chainSpecificRpcUrl — no cross-chain fallback', () => {
  it('returns null for a chain with no configured endpoint of its own', () => {
    // 5151 and 34093 carry rpcEnvKey: '' in the registry.
    for (const chainId of [5151, 34093]) {
      expect(getChainConfig(chainId).rpcEnvKey, `chain ${chainId} gained an rpcEnvKey — update this test`).toBe('');
      expect(
        chainSpecificRpcUrl(chainId),
        `chainSpecificRpcUrl(${chainId}) must be null, not another chain's endpoint`
      ).toBeNull();
    }
  });

  it('never returns the same endpoint for an unconfigured chain as for mainnet', () => {
    // This is the exact bug: both resolved to env.RPC_URL.
    const mainnet = rpcUrlForChain(50);
    expect(chainSpecificRpcUrl(5151)).not.toBe(mainnet);
  });

  it('rpcUrlForChain still falls back, since that is its documented purpose', () => {
    // Guards against "fixing" the fallback in the wrong function and breaking
    // every caller that legitimately just needs some endpoint.
    expect(rpcUrlForChain(5151)).toBeTruthy();
  });

  it('an unknown/novel chain id yields null rather than a mainnet endpoint', () => {
    // A chain that presents a valid ethstats secret is admitted dynamically
    // (#826), so unknown ids reach this code path routinely.
    expect(chainSpecificRpcUrl(999999901)).toBeNull();
  });
});

describe('height probes must not use the falling-back accessor', () => {
  const ROUTES = [
    'app/api/v1/fleet/status/route.ts',
    'app/api/v1/nodes/[id]/status/route.ts',
  ];

  it.each(ROUTES)('%s builds its RPC candidate list from chainSpecificRpcUrl', (rel) => {
    const src = readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');

    // The candidate-list builder is what feeds eth_blockNumber. It must not
    // call rpcUrlForChain, whose mainnet fallback caused the defect above.
    const builder = src.match(/function rpcCandidatesForChain[\s\S]*?\n}/)?.[0];
    expect(builder, `${rel}: rpcCandidatesForChain not found — did it get renamed?`).toBeTruthy();
    expect(
      builder!.includes('chainSpecificRpcUrl'),
      `${rel}: must resolve candidates via chainSpecificRpcUrl`
    ).toBe(true);
    expect(
      /\brpcUrlForChain\s*\(/.test(builder!),
      `${rel}: rpcCandidatesForChain must NOT call rpcUrlForChain — its fallback to ` +
        'env.RPC_URL makes every unconfigured chain report mainnet as its own height'
    ).toBe(false);
  });

  it.each(ROUTES)('%s still has a per-chain height fallback for when no probe is possible', (rel) => {
    const src = readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');
    // With chainSpecificRpcUrl returning null for most chains, the fleet-max
    // path is now the primary source for them — it must exist, or those chains
    // would report no height at all instead of a wrong one.
    expect(
      /fleetMax|chain_id|chainId/.test(src),
      `${rel}: expected a chain-scoped height fallback`
    ).toBe(true);
  });
});
