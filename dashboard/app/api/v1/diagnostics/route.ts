import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, hasPermission, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { hostValidationError } from '@/lib/public-host';
import { guardedFetch, GuardedFetchRefusedError } from '@/lib/guarded-fetch';
import { HOST_TELEMETRY_SQL } from '@/lib/node-metrics-stream';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

/**
 * #965: JSON-RPC call against a node-supplied host via guardedFetch — the
 * write-time hostValidationError() check above only screened the STRING at
 * registration time; this re-screens the resolved host RIGHT BEFORE the
 * network call (DNS-rebinding re-check) and refuses redirects. A refusal is
 * surfaced as `blocked: true` with the stated reason — never silently
 * folded into a default value that would render as healthy/empty data.
 */
async function nodeRpcCall(
  host: string,
  method: string,
  params: unknown[],
  nodeId: string,
  timeoutMs = 5000
): Promise<{ ok: true; result: unknown } | { ok: false; blocked: boolean; error: string }> {
  try {
    const response = await guardedFetch(host, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
      context: `node ${nodeId}`,
    });
    const data = await response.json();
    if (data.error) {
      return { ok: false, blocked: false, error: data.error.message ?? 'RPC error' };
    }
    return { ok: true, result: data.result };
  } catch (error) {
    if (error instanceof GuardedFetchRefusedError) {
      return { ok: false, blocked: true, error: `egress refused: ${error.reason}` };
    }
    return { ok: false, blocked: false, error: error instanceof Error ? error.message : 'Unknown error' };
  }
}

// POST /api/diagnostics - Run diagnostics on a node (admin only — #547:
// probes node.host and returns per-method results/errors, a readable SSRF
// oracle; auth.valid alone is defeated by anonymous self-issued node keys)
export async function POST(request: NextRequest) {
  try {
    // Authenticate request
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin access required');
    }

    const body = await request.json();
    const { nodeId, command } = body;

    if (!nodeId || !command) {
      return NextResponse.json(
        { error: 'Missing required fields: nodeId, command' },
        { status: 400 }
      );
    }

    // Validate node exists
    const nodeResult = await query(
      'SELECT * FROM skynet.nodes WHERE id = $1',
      [nodeId]
    );

    if (nodeResult.rowCount === 0) {
      return NextResponse.json(
        { error: 'Node not found' },
        { status: 404 }
      );
    }

    const node = nodeResult.rows[0];
    const diagnosticsDir = '/root/.openclaw/workspace/XDC-Node-Setup/scripts';

    // Issue #162 / PROD-READINESS H1: node.host is stored in the database and
    // may be attacker-controlled. Reject private/internal/non-HTTP targets so
    // the diagnostics endpoint cannot be abused as an SSRF oracle.
    const hostError = hostValidationError(node.host);
    if (hostError) {
      return NextResponse.json(
        { error: 'Invalid node host URL' },
        { status: 400 }
      );
    }

    let result: { stdout: string; stderr: string } = { stdout: '', stderr: '' };
    let diagnosticData: Record<string, unknown> = {};

    switch (command) {
      case 'health_check': {
        // Check node health via RPC
        const startTime = Date.now();
        const call = await nodeRpcCall(node.host, 'eth_syncing', [], nodeId, 5000);
        const latency = Date.now() - startTime;

        if (call.ok) {
          diagnosticData = {
            status: 'healthy',
            rpcLatency: latency,
            syncing: call.result,
            timestamp: new Date().toISOString(),
          };
        } else {
          diagnosticData = {
            status: call.blocked ? 'blocked' : 'unhealthy',
            error: call.error,
            timestamp: new Date().toISOString(),
          };
        }
        break;
      }

      case 'sync_status': {
        const [syncing, blockNumber, peers] = await Promise.all([
          nodeRpcCall(node.host, 'eth_syncing', [], nodeId),
          nodeRpcCall(node.host, 'eth_blockNumber', [], nodeId),
          nodeRpcCall(node.host, 'admin_peers', [], nodeId),
        ]);

        // #965: a refused/failed call surfaces as null/blocked, never as a
        // fabricated 0x0 block or empty peer list that would read as "node
        // is at height 0 with no peers" — that used to be indistinguishable
        // from a genuinely stalled node.
        const blocked = [syncing, blockNumber, peers].some((c) => !c.ok && c.blocked);
        diagnosticData = {
          currentBlock: blockNumber.ok ? parseInt((blockNumber.result as string) || '0x0', 16) : null,
          syncing: syncing.ok ? syncing.result : null,
          peerCount: peers.ok ? (peers.result as unknown[])?.length ?? 0 : null,
          blocked,
          errors: [syncing, blockNumber, peers]
            .filter((c): c is { ok: false; blocked: boolean; error: string } => !c.ok)
            .map((c) => c.error),
          timestamp: new Date().toISOString(),
        };
        break;
      }

      case 'peer_discovery': {
        const call = await nodeRpcCall(node.host, 'admin_peers', [], nodeId);

        if (!call.ok) {
          diagnosticData = {
            blocked: call.blocked,
            error: call.error,
            timestamp: new Date().toISOString(),
          };
          break;
        }

        const peers = (call.result as any[]) || [];
        const inbound = peers.filter((p: any) => p.network?.inbound).length;
        const outbound = peers.filter((p: any) => !p.network?.inbound).length;

        diagnosticData = {
          totalPeers: peers.length,
          inbound,
          outbound,
          peers: peers.slice(0, 10).map((p: any) => ({
            id: p.id?.slice(0, 16) + '...',
            name: p.name,
            direction: p.network?.inbound ? 'inbound' : 'outbound',
          })),
          timestamp: new Date().toISOString(),
        };
        break;
      }

      case 'disk_usage': {
        // Try to get disk usage from metrics.
        // #886: node_metrics also holds the ethstats per-block chain-event
        // stream, which never sets disk_percent/disk_used_gb/disk_total_gb.
        // Without the host-telemetry filter, "the latest row" could be a
        // chain event for this node and mask a real, recent disk reading
        // with null. disk_used_gb IS NOT NULL alone would already isolate
        // the host stream in practice, but filter on the full predicate so
        // this reads the same as every other host-telemetry lookup.
        const diskResult = await query(`
          SELECT disk_percent, disk_used_gb, disk_total_gb
          FROM skynet.node_metrics
          WHERE node_id = $1
            AND ${HOST_TELEMETRY_SQL}
          ORDER BY collected_at DESC
          LIMIT 1
        `, [nodeId]);

        diagnosticData = {
          diskPercent: diskResult.rows[0]?.disk_percent || null,
          diskUsedGB: diskResult.rows[0]?.disk_used_gb || null,
          diskTotalGB: diskResult.rows[0]?.disk_total_gb || null,
          timestamp: new Date().toISOString(),
        };
        break;
      }

      case 'memory_profile': {
        // #886: same host-telemetry-vs-chain-event reasoning as disk_usage
        // above — memory_percent only exists on the host-telemetry stream.
        const memResult = await query(`
          SELECT memory_percent
          FROM skynet.node_metrics
          WHERE node_id = $1
            AND ${HOST_TELEMETRY_SQL}
          ORDER BY collected_at DESC
          LIMIT 1
        `, [nodeId]);

        diagnosticData = {
          memoryPercent: memResult.rows[0]?.memory_percent || null,
          timestamp: new Date().toISOString(),
        };
        break;
      }

      case 'rpc_test': {
        const tests = [];
        const methods = ['eth_blockNumber', 'eth_syncing', 'net_version', 'admin_peers'];
        
        for (const method of methods) {
          const startTime = Date.now();
          const call = await nodeRpcCall(node.host, method, [], nodeId, 5000);
          const latency = Date.now() - startTime;

          if (call.ok) {
            tests.push({ method, status: 'success', latency, error: undefined });
          } else {
            tests.push({
              method,
              status: call.blocked ? 'blocked' : 'failed',
              latency,
              error: call.error,
            });
          }
        }

        diagnosticData = {
          tests,
          allPassed: tests.every((t: any) => t.status === 'success'),
          timestamp: new Date().toISOString(),
        };
        break;
      }

      default:
        return NextResponse.json(
          { error: `Unknown command: ${command}` },
          { status: 400 }
        );
    }

    return NextResponse.json({
      nodeId,
      nodeName: node.name,
      command,
      result: diagnosticData,
      executedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error running diagnostics:', error);
    return NextResponse.json(
      { error: 'Failed to run diagnostics' },
      { status: 500 }
    );
  }
}

// GET /api/diagnostics - Get available diagnostic commands
export async function GET() {
  return NextResponse.json({
    commands: [
      { id: 'health_check', name: 'Health Check', description: 'Quick RPC health check' },
      { id: 'sync_status', name: 'Sync Status', description: 'Get current sync status' },
      { id: 'peer_discovery', name: 'Peer Discovery', description: 'List connected peers' },
      { id: 'disk_usage', name: 'Disk Usage', description: 'Check disk utilization' },
      { id: 'memory_profile', name: 'Memory Profile', description: 'Check memory usage' },
      { id: 'rpc_test', name: 'RPC Test', description: 'Test RPC method availability' },
    ],
  });
}
