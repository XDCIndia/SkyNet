import { NextRequest, NextResponse } from 'next/server';
import { withTransaction, query } from '@/lib/db';
import { createErrorResponse, withErrorHandling } from '@/lib/errors';
import { hashApiKey } from '@/lib/auth';
import { logger } from '@/lib/logger';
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

/**
 * Extract the IP embedded in a fingerprint.
 * Format: coinbase@IP[:client_type[:network]]
 */
function fingerprintIp(fingerprint: string): string | null {
  const afterAt = fingerprint.split('@')[1];
  if (!afterAt) return null;
  const ip = afterAt.split(':')[0]?.trim();
  return ip || null;
}

/**
 * Best-effort client source IP (first XFF hop, then X-Real-IP).
 */
function requestIp(request: NextRequest): string | null {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip');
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
      // Find existing node by fingerprint ONLY.
      // #443 — the previous name-only fallback let anyone harvest a node's
      // API key by guessing its (publicly visible) name; fingerprints are
      // also public (coinbase@ip), so recovery additionally requires the
      // request to originate from the fingerprint's IP (checked below).
      const existingByFingerprint = await client.query(
        'SELECT id, name, fingerprint FROM skynet.nodes WHERE fingerprint = $1',
        [data.fingerprint]
      );

      const existingNode = existingByFingerprint.rows[0] || null;

      if (existingNode) {
        // Node recovery — verify the caller is at the fingerprint's IP.
        // The fingerprint is public on-chain data, so possession of the
        // fingerprint alone must never be enough to receive credentials.
        const expectedIp = fingerprintIp(data.fingerprint);
        const sourceIp = requestIp(request);
        if (expectedIp && sourceIp !== expectedIp) {
          logger.warn('Node identity recovery rejected: source IP mismatch', {
            nodeId: existingNode.id,
            fingerprint: data.fingerprint,
          });
          throw Object.assign(new Error('Forbidden'), { _status: 403, _code: 'IP_MISMATCH' });
        }

        const node = existingNode;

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

        // Rotate the agent key instead of returning the stored one:
        // keys are stored hashed (migration 034) so the old plaintext is
        // unrecoverable server-side — and a recovery that hands out the
        // long-lived key to anyone with the fingerprint was the original
        // theft vector (#443). Old keys are deactivated; the new plaintext
        // is returned exactly once, here.
        await client.query(
          'UPDATE skynet.api_keys SET is_active = false WHERE node_id = $1 AND is_active = true',
          [node.id]
        );
        await client.query(
          `INSERT INTO skynet.api_keys
           (key, key_hash, node_id, name, permissions)
           VALUES (NULL, $1, $2, $3, $4)`,
          [
            hashApiKey(apiKey),
            node.id,
            `${node.name} recovery-rotated key`,
            ['heartbeat', 'metrics', 'notifications', 'errors']
          ]
        );

        logger.info('Node identity recovery (key rotated)', {
          nodeId: node.id,
          fingerprint: data.fingerprint,
        });

        return {
          nodeId: node.id,
          name: node.name,
          apiKey,
          isNew: false,
        };
      }

      // Check if name already exists (for new registrations)
      let nodeName = data.name;
      if (nodeName) {
        const existingName = await client.query(
          'SELECT id FROM skynet.nodes WHERE name = $1',
          [nodeName]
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
      
      // Extract IP from fingerprint or use provided IP
      const hostIp = data.ip || data.fingerprint.split('@')[1] || 'unknown';

      // Insert new node with fingerprint and smart name metadata
      const nodeResult = await client.query(
        `INSERT INTO skynet.nodes 
         (name, host, role, is_active, fingerprint, coinbase, client_type, client_version, tags, network)
         VALUES ($1, $2, $3, true, $4, $5, $6, $7, $8, $9)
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
        ]
      );
      const node = nodeResult.rows[0];

      // Create API key for this node — stored hashed (migration 034);
      // the plaintext is returned exactly once, in this response.
      await client.query(
        `INSERT INTO skynet.api_keys
         (key, key_hash, node_id, name, permissions)
         VALUES (NULL, $1, $2, $3, $4)`,
        [
          hashApiKey(apiKey),
          node.id,
          `${nodeName} auto-generated key`,
          ['heartbeat', 'metrics', 'notifications', 'errors']
        ]
      );

      // #443 — nodes.agent_key is the server→agent credential used by
      // health-checker. It must NOT be the same value as the agent's
      // key: a leak of one must not compromise the other direction.
      const serverAgentKey = generateSecureApiKey();
      await client.query(
        'UPDATE skynet.nodes SET agent_key = $1 WHERE id = $2',
        [serverAgentKey, node.id]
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

    const message = result.isNew
      ? 'Node registered successfully. Please save your API key - it will not be shown again.'
      : 'Node identity recovered. A NEW API key has been issued and the previous key deactivated - save it now, it will not be shown again.';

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
    if (error?._code === 'IP_MISMATCH') {
      return NextResponse.json(
        {
          success: false,
          error: 'Recovery requests must originate from the IP in the node fingerprint',
          code: 'IP_MISMATCH',
        },
        { status: 403 }
      );
    }
    console.error('Node identity error:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Identity verification failed'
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
    fingerprintFormat: 'coinbase@ip (e.g., 0xabc123@95.217.56.168)',
    smartNameFormat: '{client}-{version}-{type}-{ip}-{network}',
    smartNameExamples: [
      'geth-v2.6.8-fullnode-65.21.27.213-mainnet',
      'gp5-v1.17.0-fullnode-95.217.56.168-mainnet',
      'erigon-v3.4.0-fullnode-65.21.27.213-mainnet',
      'nethermind-v1.30-fullnode-65.21.71.4-apothem',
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
      existing: 'Requires the request to originate from the fingerprint IP; rotates and returns a NEW apiKey (old key deactivated)',
      new: 'Auto-registers node and returns new credentials with smart naming',
    },
  });
}

export const POST = withErrorHandling(postHandler);
