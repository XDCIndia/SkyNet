import { NextRequest, NextResponse } from 'next/server';
import { withTransaction } from '@/lib/db';
import { generateApiKey, authenticateRequest } from '@/lib/auth';
import { hashApiKey } from '@/lib/api-keys';
import { chainIdForNetwork } from '@/lib/chain-id';
import { hostValidationError } from '@/lib/public-host';
import { createErrorResponse, withErrorHandling } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { getClientIP } from '@/lib/rate-limiter';
import { checkAndRecordRegistration, registrationLimits } from '@/lib/registration-quota';
import { z } from 'zod';
import crypto from 'crypto';

// Public registration schema (no auth required) with smart naming support
const PublicRegistrationSchema = z.object({
  name: z.string().min(3).max(100).regex(/^[a-zA-Z0-9._-]+$/),
  host: z.string().min(1).max(255),
  rpcUrl: z.string().url().optional(),
  role: z.enum(['masternode', 'fullnode', 'archive', 'rpc']),
  email: z.string().email().optional().or(z.literal('')),
  telegram: z.string().max(100).optional().or(z.literal('')),
  locationCity: z.string().max(100).optional(),
  locationCountry: z.string().max(5).optional(),
  // Smart naming fields
  client: z.enum(['geth', 'erigon', 'gp5', 'nethermind', 'reth', 'XDC', 'unknown']).optional(),
  clientVersion: z.string().max(100).optional(),
  // #544: allow arbitrary network names so private/random chains can register.
  // chainId wins when provided; numeric network strings parse to chain ids.
  network: z.string().optional().default('mainnet'),
  chainId: z.number().int().positive().optional(),
});

// Generate a secure API key using crypto.randomBytes
function generateSecureApiKey(): string {
  // Generate 32 bytes (256 bits) of random data and convert to hex
  const randomBytes = crypto.randomBytes(32).toString('hex');
  return 'xdc_' + randomBytes;
}

// Parse smart node name to extract components
// Format: {client}-{version}-{type}-{ip}-{network}
function parseSmartNodeName(name: string): {
  clientType: string;
  version: string;
  nodeType: string;
  ip: string;
  network: string;
} | null {
  const parts = name.split('-');
  if (parts.length < 5) return null;

  // Safe casts: length >= 5 guarantees these indices exist
  const network = parts[parts.length - 1] as string;
  const ip = (parts[parts.length - 2] as string).replace(/-/g, '.');
  const nodeType = parts[parts.length - 3] as string;
  const versionPart = parts.find((p: string) => p.startsWith('v') && /v?\d/.test(p));
  const version = versionPart ?? 'unknown';
  const clientType = parts[0] as string;

  return { clientType, version, nodeType, ip, network };
}

/**
 * POST /api/v1/nodes/register
 * Public node registration endpoint
 * No authentication required
 * Supports smart node naming format: {client}-{version}-{type}-{ip}-{network}
 *
 * Issue #58 — Pre-Flight Checks:
 * Validates nodeName (name), chainId, and clientType (client) before processing.
 */
async function postHandler(request: NextRequest) {
  let rawBody: any;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body' },
      { status: 400 }
    );
  }

  // Issue #58: Pre-flight field validation
  const preflightErrors: string[] = [];
  if (!rawBody?.name && !rawBody?.nodeName) {
    preflightErrors.push('nodeName (name) is required');
  }
  if (!rawBody?.client && !rawBody?.clientType) {
    preflightErrors.push('clientType (client) is required — must be one of: geth, erigon, gp5, nethermind, reth, XDC, unknown');
  }
  // chainId is optional in registration but warn if missing network context
  if (!rawBody?.network && !rawBody?.chainId) {
    preflightErrors.push('network or chainId is required — e.g. network: "mainnet" or chainId: 50');
  }
  if (preflightErrors.length > 0) {
    return NextResponse.json(
      {
        success: false,
        error: 'Pre-flight validation failed',
        details: preflightErrors,
      },
      { status: 400 }
    );
  }

  // Normalise: support both `nodeName` and `name`
  const body = { ...rawBody, name: rawBody.name ?? rawBody.nodeName };

  // Schema validation
  const validation = PublicRegistrationSchema.safeParse(body);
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

  // #548: host/rpcUrl feed server-side JSON-RPC fan-out (lib/collector.ts) —
  // reject loopback/private/reserved targets at registration (SSRF guard).
  for (const target of [data.host, data.rpcUrl]) {
    if (!target) continue;
    const hostError = hostValidationError(target);
    if (hostError) {
      return NextResponse.json(
        { success: false, error: `Invalid host: ${hostError}` },
        { status: 400 }
      );
    }
  }

  const apiKey = generateSecureApiKey();
  const limits = registrationLimits();

  // Parse smart node name for metadata
  const smartNameInfo = parseSmartNodeName(data.name);

  // #544 (migration 035): identity is (name, chain_id). Derive the chain the
  // same way the row's network column is derived below; an explicit chainId
  // wins. Unknown networks stay NULL (never guess a chain).
  const effectiveNetwork = smartNameInfo?.network || data.network || 'mainnet';
  const registerChainId =
    data.chainId ?? chainIdForNetwork(effectiveNetwork) ?? null;

  try {
    const result = await withTransaction(async (client) => {
      // Check if name already exists ON THIS CHAIN — a name taken on another
      // chain is a different node post-035, not a re-registration.
      // Match by name only (not host) — allows multiple clients on same IP
      const existingNode = await client.query(
        'SELECT id FROM skynet.nodes WHERE name = $1 AND chain_id IS NOT DISTINCT FROM $2',
        [data.name, registerChainId]
      );

      let node;
      let isUpdate = false;

      if (existingNode.rows.length > 0) {
        // Re-registration requires proof of ownership — fix for #279.
        // An unauthenticated caller MUST NOT be allowed to rotate the API key
        // and effectively take over any node it can guess the name of.
        const existingId = existingNode.rows[0].id;
        const auth = await authenticateRequest(request);
        if (!auth.valid) {
          // No (or invalid) auth header → name is taken, tell caller to supply key
          throw Object.assign(new Error('name taken'), { _status: 409, _code: 'NAME_TAKEN' });
        }
        // Master keys (*) are not node-scoped; only node-specific keys are accepted here
        if (auth.permissions?.includes('*') || auth.nodeId !== existingId) {
          throw Object.assign(new Error('Forbidden'), { _status: 403, _code: 'FORBIDDEN' });
        }

        // Update existing node (re-registration)
        isUpdate = true;
        const updateResult = await client.query(
          `UPDATE skynet.nodes 
           SET name = $1, host = $2, role = $3, location_city = $4, location_country = $5,
               is_active = true, email = COALESCE(NULLIF($6, ''), email),
               telegram = COALESCE(NULLIF($7, ''), telegram), updated_at = NOW(),
               client_type = COALESCE(NULLIF($8, 'unknown'), client_type),
               client_version = COALESCE($9, client_version),
               network = COALESCE($10, network)
           WHERE id = $11
           RETURNING id, name, host, role, created_at`,
          [
            data.name,
            data.host,
            data.role,
            data.locationCity || null,
            data.locationCountry || null,
            data.email || null,
            data.telegram || null,
            smartNameInfo?.clientType || data.client || null,
            smartNameInfo?.version || data.clientVersion || null,
            smartNameInfo?.network || data.network || 'mainnet',
            existingId,
          ]
        );
        node = updateResult.rows[0];
      } else {
        // #1173: quota applies to NEW registrations only (re-registration with a
        // valid key took the branch above and is exempt).
        const quotaReason = await checkAndRecordRegistration(
          (text, params) => client.query(text, params),
          { ip: getClientIP(request), email: data.email },
          limits,
        );
        if (quotaReason) {
          throw Object.assign(new Error(quotaReason), { _status: 429, _code: 'REGISTRATION_QUOTA' });
        }

        // Insert new node with smart name metadata
        const nodeResult = await client.query(
          `INSERT INTO skynet.nodes
           (name, host, role, location_city, location_country, tags, is_active, email, telegram,
            client_type, client_version, network, chain_id, registration_status)
           VALUES ($1, $2, $3, $4, $5, $6, $14, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id, name, host, role, created_at`,
          [
            data.name,
            data.host,
            data.role,
            data.locationCity || null,
            data.locationCountry || null,
            [`registered_by:${data.email || 'unknown'}`, `smart-name:${data.name}`],
            data.email || null,
            data.telegram || null,
            smartNameInfo?.clientType || data.client || 'unknown',
            smartNameInfo?.version || data.clientVersion || null,
            effectiveNetwork,
            registerChainId,
            limits.requireApproval ? 'pending' : 'approved',
            !limits.requireApproval,
          ]
        );
        node = nodeResult.rows[0];
      }

      // Create or refresh API key for this node
      if (isUpdate) {
        // Delete old keys and create fresh one
        await client.query('DELETE FROM skynet.api_keys WHERE node_id = $1', [node.id]);
      }
      // #975: mint hash-only. The plaintext key is returned to the caller
      // below (it's the bearer token the node will present on every future
      // request) but is never itself written to the row - only its
      // hashApiKey() digest is, matching what migration 226 backfills onto
      // legacy rows and what lib/auth.ts verifies against.
      await client.query(
        `INSERT INTO skynet.api_keys
         (key_hash, node_id, name, permissions)
         VALUES ($1, $2, $3, $4)`,
        [
          hashApiKey(apiKey),
          node.id,
          `${data.name} auto-generated key`,
          ['heartbeat', 'metrics', 'notifications', 'errors']
        ]
      );

      // Log registration
      logger.info('Node registered via public form with smart name', { 
        nodeId: node.id, 
        name: data.name, 
        role: data.role,
        email: data.email,
        smartNameParsed: smartNameInfo,
        clientType: smartNameInfo?.clientType || data.client,
        network: smartNameInfo?.network || data.network,
      });

      return {
        nodeId: node.id,
        name: node.name,
        host: node.host,
        role: node.role,
        createdAt: node.created_at,
        isUpdate,
      };
    });

    const httpStatus = result.isUpdate ? 200 : 201;
    return NextResponse.json({
      success: true,
      data: {
        nodeId: result.nodeId,
        name: result.name,
        host: result.host,
        role: result.role,
        createdAt: result.createdAt,
        status: !result.isUpdate && limits.requireApproval ? 'pending' : 'approved',
        apiKey,
      },
      message: 'Node registered successfully. Please save your API key - it will not be shown again.',
      setupCommand: generateSetupCommand(data.name, apiKey, data.host, data.rpcUrl),
    }, { status: httpStatus });

  } catch (error: any) {
    // Ownership check: name taken, no valid key supplied → 409
    if (error?._code === 'NAME_TAKEN') {
      return NextResponse.json(
        {
          success: false,
          error: 'name taken; supply existing key to re-register or pick a unique name',
          code: 'NAME_TAKEN',
        },
        { status: 409 }
      );
    }
    if (error?._code === 'REGISTRATION_QUOTA') {
      return NextResponse.json(
        { success: false, error: error.message, code: 'REGISTRATION_QUOTA' },
        { status: 429 }
      );
    }
    // Ownership check: key supplied but does not match this node → 403
    if (error?._code === 'FORBIDDEN') {
      return NextResponse.json(
        {
          success: false,
          error: 'Must present the current node API key to re-register',
          code: 'FORBIDDEN',
        },
        { status: 403 }
      );
    }
    // pg unique-constraint violation → 409 Conflict (#177)
    if (error?.code === '23505') {
      return NextResponse.json(
        {
          success: false,
          error: 'A node with that name already exists',
          code: 'DUPLICATE_NAME',
        },
        { status: 409 }
      );
    }
    console.error('Registration error:', error);
    return NextResponse.json(
      {
        success: false,
        error: error.message || 'Registration failed',
      },
      { status: 500 }
    );
  }
}

/**
 * Generate the curl one-liner for agent installation
 */
function generateSetupCommand(
  nodeName: string, 
  apiKey: string, 
  host: string,
  rpcUrl?: string
): string {
  const agentUrl = process.env.AGENT_INSTALL_URL || 'https://raw.githubusercontent.com/AnilChinchawale/XDCSkyNet/main/netown-agent.sh';
  const dashboardUrl = process.env.DASHBOARD_URL || 'http://localhost:3005';
  
  return `curl -fsSL "${agentUrl}" | bash -s -- \\
    --name "${nodeName}" \\
    --api-key "${apiKey}" \\
    --host "${host}" \\
    --dashboard "${dashboardUrl}"${rpcUrl ? ` \\
    --rpc-url "${rpcUrl}"` : ''}`;
}

/**
 * GET /api/v1/nodes/register
 * Get registration form schema/info
 */
export async function GET() {
  return NextResponse.json({
    schema: {
      name: 'string (3-100 chars, alphanumeric with -_)',
      host: 'string (IP or hostname)',
      rpcUrl: 'string (optional, valid URL)',
      role: 'enum: masternode, fullnode, archive, rpc',
      email: 'string (valid email for notifications)',
      locationCity: 'string (optional)',
      locationCountry: 'string (optional, ISO code)',
      client: 'enum: geth, erigon, gp5, nethermind, reth, XDC, unknown (optional)',
      clientVersion: 'string (optional, client version)',
      network: 'enum: mainnet, apothem, devnet (optional)',
    },
    smartNameFormat: '{client}-{version}-{type}-{ip}-{network}',
    smartNameExamples: [
      'geth-v2.6.8-fullnode-65.21.27.213-mainnet',
      'gp5-v1.17.0-fullnode-95.217.56.168-mainnet',
      'erigon-v3.4.0-fullnode-65.21.27.213-mainnet',
      'nethermind-v1.30-fullnode-65.21.71.4-apothem',
    ],
    roles: [
      { value: 'masternode', label: 'Masternode', description: 'Block producer node with validator responsibilities' },
      { value: 'fullnode', label: 'Full Node', description: 'Full blockchain sync, no mining' },
      { value: 'archive', label: 'Archive Node', description: 'Full historical state preservation' },
      { value: 'rpc', label: 'RPC Node', description: 'Public API endpoint node' },
    ],
  });
}

export const POST = withErrorHandling(postHandler);
