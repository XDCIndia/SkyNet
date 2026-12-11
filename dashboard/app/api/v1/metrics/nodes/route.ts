/**
 * GET /api/metrics
 *
 * Node-level metrics payload backed by Prometheus (via lib/prometheus.ts)
 * plus two direct JSON-RPC calls (eth_coinbase, admin_nodeInfo).
 *
 * Security (#513): this payload exposes operator fields (coinbase, wallet
 * balance, stake), so it requires the same Bearer API-key auth as /api/v1/*
 * routes (see lib/auth.ts).
 *
 * #410: rpcCall previously swallowed every error and returned null, so a
 * failed RPC was indistinguishable from a valid empty result. RPC calls now
 * return a structured result and the response carries an `rpc` block that
 * reports 'ok' | 'partial' | 'failed' plus per-method error details.
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryPrometheus, PROMETHEUS_QUERIES, masternodeQueries } from '@/lib/prometheus';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { LEGACY_METRICS_FLEET_MAX_HEIGHT_SQL } from '@/lib/db/queries/node-metrics';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const RPC_URL = process.env.RPC_URL || 'http://127.0.0.1:38545';

type RpcResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

async function rpcCall(method: string, params: unknown[] = []): Promise<RpcResult> {
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }

    const data = await res.json();

    if (data.error) {
      return { ok: false, error: data.error.message || 'JSON-RPC error' };
    }

    return { ok: true, result: data.result };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'RPC request failed' };
  }
}

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  try {
    // Query coinbase and node info via RPC (parallel with Prometheus)
    const [coinbaseResult, nodeInfoResult] = await Promise.all([
      rpcCall('eth_coinbase'),
      rpcCall('admin_nodeInfo'),
    ]);

    // Structured RPC status (#410): distinguish a failed RPC from a valid
    // empty result, and report partial vs. full failure.
    const rpcErrors = [
      { method: 'eth_coinbase', outcome: coinbaseResult },
      { method: 'admin_nodeInfo', outcome: nodeInfoResult },
    ]
      .filter((e) => !e.outcome.ok)
      .map((e) => ({ method: e.method, error: (e.outcome as { ok: false; error: string }).error }));

    const rpcStatus = rpcErrors.length === 0 ? 'ok' : rpcErrors.length === 2 ? 'failed' : 'partial';

    const coinbase = (coinbaseResult.ok ? (coinbaseResult.result as string) : '') || '';
    const nodeInfo = (nodeInfoResult.ok ? (nodeInfoResult.result as Record<string, unknown>) : {}) || {};

    // Extract ethstats name: prefer NODE_NAME env, fallback to node name
    const nodeName = process.env.NODE_NAME || '';
    const clientName = (nodeInfo.name as string) || '';
    const ethstatsName = nodeName || '';

    // #1164: consensus series are per-masternode; pin them to this node's
    // coinbase. No coinbase -> unmeasured (null), never another node's series.
    const mn = masternodeQueries(coinbase);
    const mnQuery = (q: string | undefined) => (q ? queryPrometheus(q) : Promise.resolve(null));

    // Query all metrics in parallel
    const results = await Promise.all([
      // Blockchain
      queryPrometheus(PROMETHEUS_QUERIES.blockHeight),
      queryPrometheus(PROMETHEUS_QUERIES.highestBlock),
      queryPrometheus(PROMETHEUS_QUERIES.peers),
      queryPrometheus(PROMETHEUS_QUERIES.peersInbound),
      queryPrometheus(PROMETHEUS_QUERIES.peersOutbound),
      queryPrometheus(PROMETHEUS_QUERIES.uptime),

      // Consensus
      queryPrometheus(PROMETHEUS_QUERIES.epoch),
      queryPrometheus(PROMETHEUS_QUERIES.epochProgress),
      mnQuery(mn?.signingRate),
      mnQuery(mn?.stakeAmount),
      mnQuery(mn?.walletBalance),
      mnQuery(mn?.totalRewards),
      mnQuery(mn?.penalties),

      // Sync
      queryPrometheus(PROMETHEUS_QUERIES.syncRate),
      queryPrometheus(PROMETHEUS_QUERIES.reorgsAdd),
      queryPrometheus(PROMETHEUS_QUERIES.reorgsDrop),

      // TxPool
      queryPrometheus(PROMETHEUS_QUERIES.txPending),
      queryPrometheus(PROMETHEUS_QUERIES.txQueued),
      queryPrometheus(PROMETHEUS_QUERIES.txSlots),
      queryPrometheus(PROMETHEUS_QUERIES.txValid),
      queryPrometheus(PROMETHEUS_QUERIES.txInvalid),
      queryPrometheus(PROMETHEUS_QUERIES.txUnderpriced),

      // Server
      queryPrometheus(PROMETHEUS_QUERIES.cpuUsage),
      queryPrometheus(PROMETHEUS_QUERIES.memoryUsed),
      queryPrometheus(PROMETHEUS_QUERIES.memoryTotal),
      queryPrometheus(PROMETHEUS_QUERIES.diskUsed),
      queryPrometheus(PROMETHEUS_QUERIES.diskTotal),
      queryPrometheus(PROMETHEUS_QUERIES.goroutines),
      queryPrometheus(PROMETHEUS_QUERIES.sysLoad),
      queryPrometheus(PROMETHEUS_QUERIES.procLoad),

      // Storage
      queryPrometheus(PROMETHEUS_QUERIES.chainDataSize),
      queryPrometheus(PROMETHEUS_QUERIES.diskReadRate),
      queryPrometheus(PROMETHEUS_QUERIES.diskWriteRate),
      queryPrometheus(PROMETHEUS_QUERIES.compactTime),
      queryPrometheus(PROMETHEUS_QUERIES.trieCacheHitRate),
      queryPrometheus(PROMETHEUS_QUERIES.trieCacheMiss),

      // Network
      queryPrometheus(PROMETHEUS_QUERIES.inboundTraffic),
      queryPrometheus(PROMETHEUS_QUERIES.outboundTraffic),
      queryPrometheus(PROMETHEUS_QUERIES.dialSuccess),
      queryPrometheus(PROMETHEUS_QUERIES.dialTotal),
      queryPrometheus(PROMETHEUS_QUERIES.eth100Traffic),
      queryPrometheus(PROMETHEUS_QUERIES.eth63Traffic),
      queryPrometheus(PROMETHEUS_QUERIES.connectionErrors),
    ]);

    const [
      blockHeight, highestBlock, peers, peersInbound, peersOutbound, uptime,
      epoch, epochProgress, signingRate, stakeAmount, walletBalance, totalRewards, penalties,
      syncRate, reorgsAdd, reorgsDrop,
      txPending, txQueued, txSlots, txValid, txInvalid, txUnderpriced,
      cpuUsage, memoryUsed, memoryTotal, diskUsed, diskTotal, goroutines, sysLoad, procLoad,
      chainDataSize, diskReadRate, diskWriteRate, compactTime, trieCacheHitRate, trieCacheMiss,
      inboundTraffic, outboundTraffic, dialSuccess, dialTotal, eth100Traffic, eth63Traffic, connectionErrors,
    ] = results;

    // Calculate sync percentage
    // Fix #31: prefer fleet max block from DB over eth_syncing.highestBlock
    // highestBlock from Prometheus is just this node's eth_syncing target, not the network tip
    const currentHeight = blockHeight || 0;
    let highest = highestBlock || currentHeight;

    // Query fleet max block from skynet DB to get actual network height
    try {
      const { queryAll: dbQueryAll } = await import('@/lib/db');
      const fleetRes = await dbQueryAll(
        LEGACY_METRICS_FLEET_MAX_HEIGHT_SQL
      );
      const fleetMax = parseInt(fleetRes[0]?.max_height || '0');
      if (fleetMax > highest) {
        highest = fleetMax;
      }
    } catch { /* fallback to Prometheus highestBlock */ }

    const syncPercent = highest > 0 ? Math.min(100, (currentHeight / highest) * 100) : 100;
    const isSyncing = syncPercent < 99.9;

    // Determine masternode status (fallback logic)
    const signingRateVal = signingRate || 0;
    let masternodeStatus: 'Active' | 'Inactive' | 'Slashed' = 'Inactive';
    if (signingRateVal >= 90) masternodeStatus = 'Active';
    else if (signingRateVal > 0 && signingRateVal < 90) masternodeStatus = 'Slashed';

    const response = {
      blockchain: {
        blockHeight: Math.floor(currentHeight),
        highestBlock: Math.floor(highest),
        syncPercent: Math.round(syncPercent * 10) / 10,
        isSyncing,
        peers: Math.floor(peers || 0),
        peersInbound: Math.floor(peersInbound || 0),
        peersOutbound: Math.floor(peersOutbound || 0),
        uptime: uptime || 0,
        chainId: '50',
        coinbase: coinbase ? coinbase.replace('0x', 'xdc') : '',
        ethstatsName,
        clientVersion: clientName,
      },
      consensus: {
        epoch: Math.floor(epoch || 0),
        epochProgress: Math.round((epochProgress || 0) * 10) / 10,
        masternodeStatus,
        signingRate: Math.round((signingRate || 0) * 10) / 10,
        stakeAmount: stakeAmount || 0,
        walletBalance: walletBalance || 0,
        totalRewards: totalRewards || 0,
        penalties: Math.floor(penalties || 0),
      },
      sync: {
        syncRate: syncRate || 0,
        reorgsAdd: Math.floor(reorgsAdd || 0),
        reorgsDrop: Math.floor(reorgsDrop || 0),
      },
      txpool: {
        pending: Math.floor(txPending || 0),
        queued: Math.floor(txQueued || 0),
        slots: Math.floor(txSlots || 0),
        valid: Math.floor(txValid || 0),
        invalid: Math.floor(txInvalid || 0),
        underpriced: Math.floor(txUnderpriced || 0),
      },
      server: {
        cpuUsage: Math.round((cpuUsage || 0) * 10) / 10,
        memoryUsed: memoryUsed || 0,
        memoryTotal: memoryTotal || (memoryUsed ? memoryUsed * 2 : 16 * 1024 * 1024 * 1024),
        diskUsed: diskUsed || 0,
        diskTotal: diskTotal || (diskUsed ? diskUsed * 1.5 : 500 * 1024 * 1024 * 1024),
        goroutines: Math.floor(goroutines || 0),
        sysLoad: sysLoad || 0,
        procLoad: procLoad || 0,
      },
      storage: {
        chainDataSize: chainDataSize || 0,
        diskReadRate: diskReadRate || 0,
        diskWriteRate: diskWriteRate || 0,
        compactTime: compactTime || 0,
        trieCacheHitRate: Math.round((trieCacheHitRate || 0) * 10) / 10,
        trieCacheMiss: Math.floor(trieCacheMiss || 0),
      },
      network: {
        totalPeers: Math.floor(peers || 0),
        inboundTraffic: inboundTraffic || 0,
        outboundTraffic: outboundTraffic || 0,
        dialSuccess: Math.floor(dialSuccess || 0),
        dialTotal: Math.floor(dialTotal || 0),
        eth100Traffic: eth100Traffic || 0,
        eth63Traffic: eth63Traffic || 0,
        connectionErrors: Math.floor(connectionErrors || 0),
      },
      rpc: {
        status: rpcStatus,
        errors: rpcErrors,
      },
      timestamp: new Date().toISOString(),
    };

    return NextResponse.json(response);
  } catch (error) {
    console.error('Error fetching metrics:', error);
    return NextResponse.json(
      { error: 'Failed to fetch metrics', timestamp: new Date().toISOString() },
      { status: 500 }
    );
  }
}
