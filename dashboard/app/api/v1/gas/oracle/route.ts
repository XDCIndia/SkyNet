import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { query } from '@/lib/db';
import { getRpcUrl, resolveNetwork, type XdcNetwork } from '@/lib/rpc';
import { chainIdForNetwork } from '@/lib/chain-id';
import { withCacheMem } from '@/lib/cache';
import {
  buildEstimate,
  meanUtilization,
  GAS_ORACLE_MODEL_VERSION,
  type OracleEstimate,
} from '@/lib/gas-oracle';

/**
 * Gas Price Oracle with confidence intervals — Issue #494
 *
 * GET /api/v1/gas/oracle?network=mainnet|apothem  (or ?chainId=50|51)
 *
 * Returns { slow, standard, fast } tier estimates (Gwei), each with a 90%
 * confidence interval derived from the recent gas-price sample distribution,
 * plus recent block-utilization from skynet.stats_blocks. Cached 30s.
 */

const CACHE_TTL_SECONDS = 30;
const RPC_TIMEOUT_MS = 3_000;

/** Live eth_gasPrice reading (Gwei), or null when the RPC is down/misbehaving. */
async function fetchRpcGasPrice(rpcUrl: string): Promise<number | null> {
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const hex = data?.result;
    if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
    const wei = Number(BigInt(hex));
    if (!Number.isFinite(wei) || wei <= 0) return null;
    return wei / 1e9;
  } catch {
    return null; // RPC 502/403/timeout — degrade to DB samples only
  }
}

async function computeOracle(network: XdcNetwork) {
  const chainId = chainIdForNetwork(network) ?? 50;

  let samples: number[] = [];
  let utilization: number | null = null;
  let dbFailed = false;

  try {
    const metricsResult = await query(
      `SELECT (metrics->>'gasPrice')::numeric AS gwei
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - INTERVAL '10 minutes'
         AND (metrics->>'gasPrice')::numeric > 0
       ORDER BY collected_at DESC
       LIMIT 500`
    );
    samples = metricsResult.rows
      .map((r: { gwei: string | number }) => Number(r.gwei))
      .filter((v: number) => Number.isFinite(v) && v > 0);

    const blocksResult = await query(
      `SELECT gas_used, gas_limit
       FROM skynet.stats_blocks
       WHERE chain_id = $1
         AND gas_used IS NOT NULL AND gas_limit IS NOT NULL AND gas_limit > 0
       ORDER BY number DESC
       LIMIT 50`,
      [chainId]
    );
    utilization = meanUtilization(
      blocksResult.rows.map((r: { gas_used: string | number; gas_limit: string | number }) => ({
        gasUsed: Number(r.gas_used),
        gasLimit: Number(r.gas_limit),
      }))
    );
  } catch (error) {
    console.error('Gas oracle DB error:', error);
    dbFailed = true;
  }

  const rpcGasPrice = await fetchRpcGasPrice(getRpcUrl(network));
  const estimate: OracleEstimate = buildEstimate({ samples, rpcGasPriceGwei: rpcGasPrice, utilization });

  return {
    network,
    chainId,
    unit: 'Gwei',
    slow: estimate.slow,
    standard: estimate.standard,
    fast: estimate.fast,
    rpcGasPrice,
    utilization: estimate.utilization,
    congestionMultiplier: estimate.congestionMultiplier,
    sampleSize: estimate.sampleSize,
    modelVersion: GAS_ORACLE_MODEL_VERSION,
    computedAt: new Date().toISOString(),
    cacheTtlSeconds: CACHE_TTL_SECONDS,
    ...(estimate.fallback ? { fallback: true } : {}),
    ...(dbFailed ? { degraded: true } : {}),
  };
}

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  // Accept both ?network= and ?chainId= (chainId 51 → apothem, else mainnet).
  const network = resolveNetwork(params.get('network') ?? params.get('chainId'));

  try {
    const data = await withCacheMem(`gas:oracle:${network}`, CACHE_TTL_SECONDS * 1000, () => computeOracle(network));
    return NextResponse.json(data, {
      status: 200,
      headers: { 'Cache-Control': `public, s-maxage=${CACHE_TTL_SECONDS}` },
    });
  } catch (error) {
    console.error('Gas oracle error:', error);
    // Never hard-fail wallets integrating against this — return static defaults.
    const estimate = buildEstimate({ samples: [] });
    return NextResponse.json(
      {
        network,
        chainId: chainIdForNetwork(network) ?? 50,
        unit: 'Gwei',
        slow: estimate.slow,
        standard: estimate.standard,
        fast: estimate.fast,
        rpcGasPrice: null,
        utilization: null,
        congestionMultiplier: 1,
        sampleSize: 0,
        modelVersion: GAS_ORACLE_MODEL_VERSION,
        computedAt: new Date().toISOString(),
        cacheTtlSeconds: CACHE_TTL_SECONDS,
        fallback: true,
        degraded: true,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
