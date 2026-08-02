import { NextRequest, NextResponse } from 'next/server';
import { withTransaction, query } from '@/lib/db';
import { hashApiKey } from '@/lib/api-keys';
import { createErrorResponse, withErrorHandling } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { getClientIP } from '@/lib/rate-limiter';
import { chainIdForNetwork } from '@/lib/chain-id';
import { extractFingerprintIp } from '@/lib/fingerprint';
import { hostValidationError } from '@/lib/public-host';
import { z } from 'zod';
import crypto from 'crypto';

// Node identity schema with smart naming support
const NodeIdentitySchema = z.object({
  fingerprint: z.string().min(1).max(100),
  coinbase: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  ip: z.string().max(100).optional(),
  clientType: z.enum(['geth', 'erigon', 'gp5', 'nethermind', 'reth', 'XDC', 'unknown']).optional().default('unknown'),
  clientVersion: z.string().max(200).optional(),
  // Smart naming fields
  name: z.string().min(3).max(100).regex(/^[a-zA-Z0-9._-]+$/).optional(),
  network: z.enum(['mainnet', 'apothem', 'devnet']).optional().default('mainnet'),
  role: z.enum(['masternode', 'fullnode', 'archive', 'rpc']).optional().default('fullnode'),
});

// Generate a secure API key using crypto.randomBytes
function generateSecureApiKey(): string {
  // Generate 32 bytes (256 bits) of random data and convert to hex
  const randomBytes = crypto.randomBytes(32).toString('hex');
  return 'xdc_' + randomBytes;
}

// Parse smart node name to extract components
// Format: {client}-{version}-{type}-{ip}-{network}
// Example: geth-v2.6.8-fullnode-65.21.27.213-mainnet
function parseSmartNodeName(name: string): {
  clientType: string;
  version: string;
  nodeType: string;
  ip: string;
  network: string;
} | null {
  const parts = name.split('-');
  if (parts.length < 5) return null;

  // Last part is network — safe cast: length >= 5 guarantees these indices exist
  const network = parts[parts.length - 1] as string;
  // Second to last is IP (with dashes instead of dots)
  const ip = (parts[parts.length - 2] as string).replace(/-/g, '.');
  // Third from last is node type
  const nodeType = parts[parts.length - 3] as string;
  // Version is typically second part (starts with v)
  const versionPart = parts.find((p: string) => p.startsWith('v') && /v?\d/.test(p));
  const version = versionPart ?? 'unknown';
  // Client is first part
  const clientType = parts[0] as string;

  return { clientType, version, nodeType, ip, network };
}

/**
 * POST /api/v1/nodes/identify
 * Node identity endpoint for auto-registration and recovery
 * Accepts fingerprint (coinbase@ip) and returns node credentials
 *
 * If fingerprint exists: return existing node credentials (recovery)
 * If fingerprint is new: auto-register and return new credentials
 */
async function postHandler(request: NextRequest) {
  const body = await request.json();
  
  // Validate request body
  const validation = NodeIdentitySchema.safeParse(body);
  if (!validation.success) {
    return NextResponse.json(
      { 
        success: false, 
        error: 'Validation failed',
        details: validation.error.errors 
      },
      { status: 400 }
    );
  }

  const data = validation.data;
  const apiKey = generateSecureApiKey();
  
  try {
    const result = await withTransaction(async (client) => {
      // First, try to find existing node by fingerprint
      // Fingerprint format: coinbase@IP:client_type:network (includes network to prevent mainnet/apothem collision)
      // #204 — schema column is `agent_key`, not `api_key`. The full bearer
      // token's hash also lives in `skynet.api_keys.key_hash` (#975; already
      // inserted below).
      const existingByFingerprint = await client.query(
        'SELECT id, name, agent_key, fingerprint FROM skynet.nodes WHERE fingerprint = $1',
        [data.fingerprint]
      );

      // SECURITY (#507): no name-based recovery. Node names are public via
      // /api/v1/nodes, so matching by name let anyone steal a node's API key.
      // Recovery is fingerprint-only (coinbase@IP:client:network); a rebuilt
      // container with a new fingerprint registers as a new node instead.
      const existingNode = existingByFingerprint.rows[0] || null;

      if (existingNode) {
        // SECURITY (#534): every fingerprint component (coinbase, IP, client
        // type, network) is broadcast publicly on the anon WS nodes channel,
        // so presenting the fingerprint proves nothing by itself — it made
        // this endpoint a key-recovery oracle for any fingerprinted node.
        // Bind recovery to the peer: the connection's real IP (proxy-set,
        // see #533) must match the fingerprint's IP component. A remote
        // attacker cannot complete TCP from the victim's IP and receive the
        // response; a legitimate restart from the same host/NAT still works.
        const peerIp = getClientIP(request);
        const fingerprintIp = extractFingerprintIp(data.fingerprint);
        if (!fingerprintIp || peerIp === 'unknown' || peerIp !== fingerprintIp) {
          logger.warn('Node identity recovery rejected: peer IP mismatch', {
            nodeId: existingNode.id,
            matchedBy: 'fingerprint',
          });
          return { rejected: true as const };
        }

        // Node recovery - found by fingerprint, peer IP verified
        const node = existingNode;
        
        // Update fingerprint if it changed (container rebuild)
        if (node.fingerprint !== data.fingerprint) {
          await client.query(
            'UPDATE skynet.nodes SET fingerprint = $1, updated_at = NOW() WHERE id = $2',
            [data.fingerprint, node.id]
          );
        }

        // Update network if provided and different (fixes mainnet/apothem mismatches)
        if (data.network) {
          await client.query(
            'UPDATE skynet.nodes SET network = $1, updated_at = NOW() WHERE id = $2 AND network != $1',
            [data.network, node.id]
          );
        }
        
        // Update client info if provided
        if (data.clientType || data.clientVersion) {
          await client.query(
            `UPDATE skynet.nodes 
             SET client_type = COALESCE(NULLIF($1, 'unknown'), client_type),
                 client_version = COALESCE($2, client_version),
                 updated_at = NOW()
             WHERE id = $3`,
            [data.clientType || null, data.clientVersion || null, node.id]
          );
        }

        logger.info('Node identity recovery', { 
          nodeId: node.id, 
          fingerprint: data.fingerprint,
          matchedBy: 'fingerprint'
        });

        return {
          nodeId: node.id,
          name: node.name,
          apiKey: node.agent_key,
          isNew: false,
        };
      }

      // Check if name already exists on THIS chain (for new registrations).
      // #544 (migration 035): identity is (name, chain_id) — a name taken on
      // another chain is fine; only a same-chain collision gets a suffix.
      const identifyChainId = chainIdForNetwork(data.network) ?? null;
      let nodeName = data.name;
      if (nodeName) {
        const existingName = await client.query(
          'SELECT id FROM skynet.nodes WHERE name = $1 AND chain_id IS NOT DISTINCT FROM $2',
          [nodeName, identifyChainId]
        );
        if (existingName.rows.length > 0) {
          // Append random suffix to make name unique
          nodeName = `${nodeName}-${Math.floor(Math.random() * 10000)}`;
        }
      } else {
        // Generate name from fingerprint
        const fingerprintHash = data.fingerprint.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
        nodeName = `xdc-${data.clientType || 'node'}-${fingerprintHash}`;
      }

      // Parse smart node name for metadata extraction
      const smartNameInfo = parseSmartNodeName(nodeName);

      // Extract IP from fingerprint or use provided IP. Use the same parser
      // as the recovery path: a naive split('@')[1] keeps the
      // `:client:network` suffix, which then fails host validation below.
      const hostIp = data.ip || extractFingerprintIp(data.fingerprint) || 'unknown';

      // R9: hostIp is stored verbatim on the new node row, and server-side
      // jobs (lib/collector.ts) POST JSON-RPC to every active node's host —
      // the same blind-SSRF primitive #548 closed on /register. Apply the
      // identical guard here. 'unknown' means no fetchable host was supplied.
      // (The recovery path above never stores a host, so it is not gated —
      // gating it would also break private-fleet recovery behind NAT.)
      if (hostIp !== 'unknown') {
        const hostError = hostValidationError(hostIp);
        if (hostError) {
          return { hostRejected: true as const, reason: hostError };
        }
      }

      // R9: hostIp is stored verbatim on the new node row, and server-side
      // jobs (lib/collector.ts) POST JSON-RPC to every active node's host —
      // the same blind-SSRF primitive #548 closed on /register. Apply the
      // identical guard here. 'unknown' means no fetchable host was supplied.
      // (The recovery path above never stores a host, so it is not gated —
      // gating it would also break private-fleet recovery behind NAT.)
      if (hostIp !== 'unknown') {
        const hostError = hostValidationError(hostIp);
        if (hostError) {
          return { hostRejected: true as const, reason: hostError };
        }
      }

      // Insert new node with fingerprint and smart name metadata
      const nodeResult = await client.query(
        `INSERT INTO skynet.nodes
         (name, host, role, is_active, fingerprint, coinbase, client_type, client_version, tags, network, chain_id)
         VALUES ($1, $2, $3, true, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, name, created_at`,
        [
          nodeName,
          hostIp,
          data.role || 'fullnode',
          data.fingerprint,
          data.coinbase || null,
          smartNameInfo?.clientType || data.clientType || 'unknown',
          smartNameInfo?.version || data.clientVersion || null,
          ['auto-registered', `fingerprint:${data.fingerprint}`, `smart-name:${nodeName}`],
          data.network || 'mainnet',
          identifyChainId,
        ]
      );
      const node = nodeResult.rows[0];

      // Create API key for this node.
      // #975: mint hash-only — only hashApiKey()'s digest is persisted to
      // skynet.api_keys.key_hash, matching migration 226's backfill and what
      // lib/auth.ts/ws-server.ts/lib/ethstats-auth.ts verify against. The
      // plaintext apiKey is still returned to the caller below (it's the
      // bearer token the node presents on every future request) and is still
      // separately written to skynet.nodes.agent_key just below — that
      // denormalized column is a documented, out-of-scope residual plaintext
      // exposure for this issue (#975), not something this change fixes.
      await client.query(
        `INSERT INTO skynet.api_keys
         (key_hash, node_id, name, permissions)
         VALUES ($1, $2, $3, $4)`,
        [
          hashApiKey(apiKey),
          node.id,
          `${nodeName} auto-generated key`,
          ['heartbeat', 'metrics', 'notifications', 'errors']
        ]
      );

      // #204 — schema column is `agent_key`, not `api_key`. Denormalized
      // plaintext copy for fast lookup (services/health-checker.ts's outbound
      // Bearer header and the recovery path above read it directly); the
      // canonical bearer token now lives hashed-only in
      // skynet.api_keys.key_hash (inserted just above). Left as plaintext
      // deliberately — out of scope for #975, see the PR description.
      await client.query(
        'UPDATE skynet.nodes SET agent_key = $1 WHERE id = $2',
        [apiKey, node.id]
      );

      logger.info('Node auto-registered via identity with smart name', { 
        nodeId: node.id, 
        name: nodeName, 
        fingerprint: data.fingerprint,
        clientType: data.clientType,
        network: data.network,
        smartNameParsed: smartNameInfo
      });

      return {
        nodeId: node.id,
        name: node.name,
        apiKey: apiKey,
        isNew: true,
        createdAt: node.created_at,
      };
    });

    if ('rejected' in result) {
      // Generic error — do not reveal which check failed.
      return NextResponse.json(
        { success: false, error: 'Identity verification failed' },
        { status: 403 }
      );
    }

    if ('hostRejected' in result) {
      return NextResponse.json(
        { success: false, error: `Invalid host: ${result.reason}` },
        { status: 400 }
      );
    }

    const message = result.isNew 
      ? 'Node registered successfully. Please save your API key - it will not be shown again.'
      : 'Node identity recovered. Use the provided credentials.';

    return NextResponse.json({
      success: true,
      data: {
        nodeId: result.nodeId,
        name: result.name,
        apiKey: result.apiKey,
        isNew: result.isNew,
        ...(result.createdAt && { createdAt: result.createdAt }),
      },
      message,
    }, { status: result.isNew ? 201 : 200 });

  } catch (error: any) {
    console.error('Node identity error:', error);
    return NextResponse.json(
      { 
        success: false, 
        error: error.message || 'Identity verification failed' 
      },
      { status: 500 }
    );
  }
}

/**
 * GET /api/v1/nodes/identify
 * Get identity endpoint info
 */
export async function GET() {
  return NextResponse.json({
    description: 'Node identity and auto-registration endpoint',
    fingerprintFormat: 'coinbase@ip (e.g., 0xabc123@203.0.113.10)',
    smartNameFormat: '{client}-{version}-{type}-{ip}-{network}',
    smartNameExamples: [
      'geth-v2.6.8-fullnode-203-0-113-10-mainnet',
      'gp5-v1.17.0-fullnode-203-0-113-11-mainnet',
      'erigon-v3.4.0-fullnode-203-0-113-12-mainnet',
      'nethermind-v1.30-fullnode-203-0-113-13-apothem',
    ],
    schema: {
      fingerprint: 'string (required, unique identifier)',
      coinbase: 'string (optional, 0x-prefixed Ethereum address)',
      ip: 'string (optional, IP address)',
      clientType: 'enum: geth, erigon, gp5, nethermind, XDC, unknown',
      clientVersion: 'string (optional, client version)',
      name: 'string (optional, smart node name)',
      network: 'enum: mainnet, apothem, devnet',
      role: 'enum: masternode, fullnode, archive, rpc',
    },
    behavior: {
      existing: 'Returns existing nodeId and apiKey (node recovery) — only when the request originates from the IP in the fingerprint',
      new: 'Auto-registers node and returns new credentials with smart naming',
    },
  });
}

export const POST = withErrorHandling(postHandler);
