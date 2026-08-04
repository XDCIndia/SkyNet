import { NextRequest, NextResponse } from 'next/server';
import { withTransaction, query } from '@/lib/db';
import { hashApiKey } from '@/lib/api-keys';
import { createErrorResponse, withErrorHandling } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { getClientIP, UNTRUSTED_CLIENT_IP } from '@/lib/rate-limiter';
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

// #1050: this endpoint is open by design (no credential-in-advance model
// exists for the fleet — ~838 nodes arrive via ethstats, a handful via the
// agent), so it cannot require auth without breaking legitimate onboarding.
// These two caps bound the damage of automated farming instead: a hard
// ceiling on total auto-minted keys (circuit breaker for runaway abuse) and
// a per-peer-IP burst limit (the actual anti-farming control — a real
// operator never registers dozens of nodes from one address in an hour).
// Both are enforced against skynet.nodes.tags, which every row on this path
// already populates — no new column/migration needed. Not a full fix: an
// attacker rotating source IPs still mints one key per IP per window, up to
// the global ceiling; see the PR description for what this does not stop.
const MAX_AUTO_REGISTERED_NODES_TOTAL = 500; // ~4 in production today
const MAX_AUTO_REGISTRATIONS_PER_IP_PER_HOUR = 20;
const AUTO_REGISTRATION_CAP_WINDOW_HOURS = 1;

/**
 * Fire-and-forget anomaly alert for a capped registration burst. Reuses the
 * existing skynet.alerts fingerprint-dedup convention (unique partial index
 * on fingerprint, migration 006) rather than inventing a new channel — same
 * pattern as lib/threat-intel.ts's raiseAlert. Never throws: an alerting
 * failure (e.g. table not migrated yet) must not block the 429 response.
 */
async function raiseRegistrationCapAlert(
  scope: 'global' | 'per_ip',
  peerIp: string
): Promise<void> {
  const fingerprint =
    scope === 'global' ? 'node-registration-cap:global' : `node-registration-cap:${peerIp}`;
  const severity = scope === 'global' ? 'critical' : 'warning';
  const title =
    scope === 'global'
      ? 'Auto-registration global cap reached'
      : `Auto-registration burst from ${peerIp}`;
  const message =
    scope === 'global'
      ? `skynet.nodes has reached the auto-registered node ceiling (${MAX_AUTO_REGISTERED_NODES_TOTAL}). New keyless registrations via /api/v1/nodes/identify are being refused until an operator reviews and either raises the limit or prunes stale auto-registered rows.`
      : `More than ${MAX_AUTO_REGISTRATIONS_PER_IP_PER_HOUR} auto-registrations from ${peerIp} in the last ${AUTO_REGISTRATION_CAP_WINDOW_HOURS} hour(s). Registration refused for this source — investigate for credential farming (#1050).`;
  try {
    await query(
      `INSERT INTO skynet.alerts (severity, title, message, status, fingerprint, triggered_at)
       VALUES ($1, $2, $3, 'active', $4, NOW())
       ON CONFLICT (fingerprint) DO UPDATE SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
      [severity, title, message, fingerprint]
    );
  } catch {
    // alerts table missing or insert failed — never block on this.
  }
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
  // Computed once and reused for both the recovery peer-IP binding (#534)
  // and the new-registration cap check (#1050) below.
  const peerIp = getClientIP(request);

  type IdentifyResult =
    | { rejected: true }
    | { ipCheckUnavailable: true }
    | { hostRejected: true; reason: string }
    | { capped: true; scope: 'global' | 'per_ip'; peerIp: string }
    | { nodeId: string; name: string; apiKey: string; isNew: false }
    | { nodeId: string; name: string; apiKey: string; isNew: true; createdAt: Date };

  try {
    const result = await withTransaction<IdentifyResult>(async (client) => {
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
        const fingerprintIp = extractFingerprintIp(data.fingerprint);
        if (!fingerprintIp) {
          logger.warn('Node identity recovery rejected: fingerprint has no IP component', {
            nodeId: existingNode.id,
            matchedBy: 'fingerprint',
          });
          return { rejected: true as const };
        }

        // #1068: peerIp === UNTRUSTED_CLIENT_IP means RATE_LIMIT_TRUST_PROXY_HOPS
        // is not configured at all, so this check cannot be evaluated — that is
        // a deployment/config fact, not evidence this recovery attempt is
        // fraudulent. Treating it as a mismatch (the prior behavior) silently
        // and permanently denies every recovery on any environment that forgot
        // the env var, indistinguishable from an actual IP-mismatch attack —
        // "nodes mysteriously can't recover" with no signal pointing at the
        // real cause. Refuse to *evaluate* the check instead: recovery still
        // does not succeed here (the #534 IP-binding invariant cannot be
        // verified, so we must not fail open), but the caller and the logs
        // get a distinct, honest reason rather than a generic denial.
        if (peerIp === UNTRUSTED_CLIENT_IP) {
          logger.error(
            'Node identity recovery cannot be evaluated: peer IP is not determinable ' +
            '(RATE_LIMIT_TRUST_PROXY_HOPS is not configured)',
            { nodeId: existingNode.id }
          );
          return { ipCheckUnavailable: true as const };
        }

        if (peerIp === 'unknown' || peerIp !== fingerprintIp) {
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

      // #1050: bound keyless minting right before we actually mint one —
      // checked here (not earlier) so SSRF/name-collision handling above
      // still runs unconditionally, and only requests that would otherwise
      // succeed are counted against the caps. registrationTag is stored on
      // the new row below so this same query also serves as the per-IP
      // burst counter for subsequent requests — no schema change needed,
      // skynet.nodes.tags is already a flexible column every row here sets.
      const registrationTag = `registered-from:${peerIp}`;
      const capCheck = await client.query(
        `SELECT
           (SELECT COUNT(*) FROM skynet.nodes WHERE 'auto-registered' = ANY(tags)) AS total_auto,
           (SELECT COUNT(*) FROM skynet.nodes
              WHERE 'auto-registered' = ANY(tags)
                AND $1 = ANY(tags)
                AND created_at > NOW() - ($2 || ' hours')::interval) AS recent_from_ip`,
        [registrationTag, String(AUTO_REGISTRATION_CAP_WINDOW_HOURS)]
      );
      const totalAuto = Number(capCheck.rows[0]?.total_auto ?? 0);
      const recentFromIp = Number(capCheck.rows[0]?.recent_from_ip ?? 0);

      if (totalAuto >= MAX_AUTO_REGISTERED_NODES_TOTAL) {
        return { capped: true as const, scope: 'global' as const, peerIp };
      }
      if (recentFromIp >= MAX_AUTO_REGISTRATIONS_PER_IP_PER_HOUR) {
        return { capped: true as const, scope: 'per_ip' as const, peerIp };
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
          ['auto-registered', `fingerprint:${data.fingerprint}`, `smart-name:${nodeName}`, registrationTag],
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

    if ('ipCheckUnavailable' in result) {
      // #1068: distinct from 'rejected' above — this is not a failed
      // mismatch check, it is an inability to evaluate the check at all
      // (RATE_LIMIT_TRUST_PROXY_HOPS unconfigured). 503 signals a transient,
      // operator-fixable condition rather than a rejected credential; the
      // real cause is logged server-side only (see the ipCheckUnavailable
      // branch above) so this response does not disclose internals.
      return NextResponse.json(
        {
          success: false,
          error: 'Identity recovery is temporarily unavailable',
          code: 'IP_VERIFICATION_UNAVAILABLE',
        },
        { status: 503 }
      );
    }

    if ('capped' in result) {
      // #1050: surface the burst as an operator-facing alert (fingerprint
      // deduped, so a sustained burst only creates one active row) rather
      // than only logging it — this is exactly the signal an operator wants.
      await raiseRegistrationCapAlert(result.scope, result.peerIp);
      logger.warn('Node auto-registration capped', {
        scope: result.scope,
        peerIp: result.peerIp,
      });
      return NextResponse.json(
        {
          success: false,
          error: 'Registration temporarily unavailable — capacity limit reached',
          code: 'REGISTRATION_CAPPED',
        },
        { status: 429 }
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
        ...(result.isNew && { createdAt: result.createdAt }),
      },
      message,
    }, { status: result.isNew ? 201 : 200 });

  } catch (error) {
    // #1051: do not echo error.message to the caller — it can carry
    // internal detail (driver/query errors, stack fragments). Log the full
    // error server-side only and return a generic message.
    logger.error('Node identity error', error as Error);
    return NextResponse.json(
      {
        success: false,
        error: 'Identity verification failed',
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
