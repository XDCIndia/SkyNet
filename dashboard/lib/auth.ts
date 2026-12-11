import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { verifySessionToken } from './rbac';
import { hashApiKey } from './api-keys';

/**
 * Constant-time comparison of two secrets that may differ in length.
 *
 * `crypto.timingSafeEqual` throws if its two buffers are not the same
 * length, so a naive "fix" for a length side-channel (comparing raw
 * `Buffer.from(a)`/`Buffer.from(b)` directly) either has to keep a
 * length-check fast path — which itself leaks length via timing, since it
 * bails out before ever calling `timingSafeEqual` — or crashes on mismatched
 * input. Hashing both sides to a fixed-width (32-byte) digest first removes
 * the branch entirely: `timingSafeEqual` always runs over two 32-byte
 * buffers, so the code takes the same path and does the same amount of work
 * whether the inputs match in length or not (#1052).
 */
function timingSafeStringEqual(a: string, b: string): boolean {
  const aHash = crypto.createHash('sha256').update(a, 'utf8').digest();
  const bHash = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

export interface AuthResult {
  valid: boolean;
  nodeId?: string;
  permissions?: string[];
  error?: string;
  /**
   * True when authentication could not be completed because the auth backend
   * (e.g. DB lookup for node-scoped keys) was unavailable. Callers must map
   * this to 503, not 401. Invalid/missing credentials remain 401.
   */
  backendError?: boolean;
  /**
   * Issue #815: present only when the caller authenticated with an RBAC SSO
   * session token (lib/rbac.ts issueSessionToken), never for a master or
   * node-scoped API key. Carried through for audit-log attribution — see
   * services/audit-log.ts extractRequestMeta, which prefers this identity
   * over the hashed-credential fallback when present.
   */
  rbacIdentity?: { email: string; org: string; roles: string[] };
}

/**
 * Authenticate a request using Bearer token from Authorization header
 * Validates against API_KEYS env var (comma-separated list)
 */
export async function authenticateRequest(req: NextRequest): Promise<AuthResult> {
  const authHeader = req.headers.get('authorization');

  if (!authHeader) {
    return { valid: false, error: 'Missing Authorization header' };
  }

  const [scheme, token] = authHeader.split(' ');

  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return { valid: false, error: 'Invalid Authorization format. Use: Bearer <token>' };
  }

  // Get allowed API keys from env
  const apiKeysEnv = process.env.API_KEYS ?? '';
  const allowedKeys = apiKeysEnv.split(',').map((k: string) => k.trim()).filter(Boolean);

  if (allowedKeys.length === 0) {
    // Fail closed: a misconfigured API_KEYS must never open the API.
    // env.ts already requires API_KEYS in production; this is the runtime backstop.
    if (process.env.NODE_ENV === 'production') {
      console.error('AUTH FAIL-CLOSED: API_KEYS not configured in production');
      return { valid: false, error: 'Authentication not configured' };
    }

    // #1045: this branch used to key "insecure mode" off NODE_ENV !==
    // 'production', which makes the unsafe path (any non-empty bearer token,
    // full `*` permissions) the DEFAULT whenever NODE_ENV is missing or
    // typo'd — e.g. a staging/preview deploy that forgot to set
    // NODE_ENV=production gets silently wide open. Invert it: the insecure
    // path now requires an explicit opt-in via ALLOW_INSECURE_AUTH=true, so a
    // missing/mistyped NODE_ENV fails CLOSED instead of open. Contributors
    // who want the old "run locally without setting API_KEYS at all"
    // convenience set the flag themselves; this must never be set outside
    // local development.
    if (process.env.ALLOW_INSECURE_AUTH === 'true') {
      console.warn(
        'AUTH INSECURE MODE: API_KEYS not configured and ALLOW_INSECURE_AUTH=true — ' +
        'accepting ANY non-empty bearer token with full (*) permissions. ' +
        'This must never be set outside local development.'
      );
      return { valid: true, permissions: ['*'] };
    }

    console.error(
      'AUTH FAIL-CLOSED: API_KEYS not configured and ALLOW_INSECURE_AUTH is not set ' +
      '(refusing all requests). Set ALLOW_INSECURE_AUTH=true for local development, ' +
      'or configure API_KEYS.'
    );
    return { valid: false, error: 'Authentication not configured' };
  }

  // Check if token is a valid master API key (timing-safe comparison, and
  // free of the length side-channel a raw-buffer timingSafeEqual would have
  // — see timingSafeStringEqual above, #1052).
  const isValidMasterKey = allowedKeys.some((key: string) => timingSafeStringEqual(token, key));
  if (isValidMasterKey) {
    return {
      valid: true,
      permissions: ['*'] // Master keys have all permissions
    };
  }

  // Issue #815: RBAC (organizations/roles/SSO, lib/rbac.ts) computed
  // effective permissions but nothing ever consulted them here — assigning
  // a role had zero effect on API access. This recognizes a signed RBAC SSO
  // session token (minted by issueSessionToken after an SSO login) as a
  // second, additive credential type and folds its resolved role
  // permissions into the AuthResult that every route's hasPermission()
  // check already reads. It changes nothing about the master-key or
  // node-API-key paths above/below: verifySessionToken only returns
  // non-null for a validly-signed, unexpired session JWT, so a master key,
  // a node key, or a bogus token all fall straight through to the existing
  // behavior. A session with no assigned roles resolves to permissions: []
  // (fails every hasPermission check — fail closed, matching the "no role"
  // decision documented in lib/auth.ts and issue #815).
  const rbacSession = verifySessionToken(token);
  if (rbacSession) {
    return {
      valid: true,
      permissions: rbacSession.permissions,
      rbacIdentity: {
        email: rbacSession.email,
        org: rbacSession.org,
        roles: rbacSession.roles,
      },
    };
  }

  // Check if token is a node-specific API key in the database.
  //
  // #975: verify against key_hash (hash-at-rest, migrations 121/226), not
  // the plaintext `key` column. hashApiKey() is a pure sync function (never
  // throws for a string input) so it is computed here, OUTSIDE the try/catch
  // below — that catch's error path ('Authentication service error') must
  // stay a signal for an actual DB failure, never conflated with a hashing
  // step.
  //
  // `key_hash IS NULL AND key = $2` is a time-boxed fallback for any row
  // migration 226 did not backfill (226 backfills every existing row, so in
  // steady state this arm is dead) — it exists only to guard the fleet's
  // live keys against a deploy-order race between the migration and this
  // code landing. Remove this fallback arm once
  // `SELECT count(*) FROM skynet.api_keys WHERE is_active AND key_hash IS NULL`
  // is confirmed 0 in production.
  const tokenHash = hashApiKey(token);
  try {
    const { getPool } = await import('./db');
    const pool = getPool();
    const result = await pool.query(
      `SELECT id, node_id, permissions FROM skynet.api_keys
       WHERE is_active = true AND (key_hash = $1 OR (key_hash IS NULL AND key = $2))`,
      [tokenHash, token]
    );

    if (result.rows.length === 0) {
      return { valid: false, error: 'Invalid API key' };
    }

    // Update last_used_at
    await pool.query(
      `UPDATE skynet.api_keys SET last_used_at = NOW() WHERE id = $1`,
      [result.rows[0].id]
    );

    return {
      valid: true,
      nodeId: result.rows[0].node_id,
      permissions: result.rows[0].permissions
    };
  } catch (error) {
    console.error('Auth DB error:', error);
    return {
      valid: false,
      backendError: true,
      error: 'Authentication service temporarily unavailable',
    };
  }
}

/**
 * Check if the authenticated request has required permission
 */
export function hasPermission(auth: AuthResult, permission: string): boolean {
  if (!auth.valid) return false;
  if (auth.permissions?.includes('*')) return true;
  return auth.permissions?.includes(permission) ?? false;
}

/**
 * Write-route gate (#1089): `authenticateRequest().valid` only proves the
 * caller holds *some* key, and POST /api/v1/nodes/register mints one for any
 * anonymous caller (permissions heartbeat/metrics/notifications/errors).
 * Returns a 403 response when `auth` lacks `permission` (master keys carry
 * '*'), else null: `const denied = requirePermission(auth, 'admin'); if (denied) return denied;`
 */
export function requirePermission(auth: AuthResult, permission: string): NextResponse | null {
  return hasPermission(auth, permission) ? null : forbiddenResponse(`Missing permission: ${permission}`);
}

/**
 * Create a standard 401 error response
 */
export function unauthorizedResponse(message = 'Unauthorized'): NextResponse {
  return NextResponse.json(
    { error: message, code: 'UNAUTHORIZED' },
    { status: 401 }
  );
}

/**
 * Create a standard 503 error response (no internal details).
 */
export function serviceUnavailableResponse(message = 'Service temporarily unavailable'): NextResponse {
  return NextResponse.json(
    { error: message, code: 'SERVICE_UNAVAILABLE' },
    { status: 503 }
  );
}

/**
 * Map an AuthResult failure to the correct HTTP response.
 * - backend unavailable -> 503
 * - invalid/missing credentials -> 401
 */
export function authFailureResponse(auth: AuthResult): NextResponse {
  if (auth.backendError) {
    return serviceUnavailableResponse(auth.error ?? 'Authentication service temporarily unavailable');
  }
  return unauthorizedResponse(auth.error);
}

/**
 * Create a standard 403 error response
 */
export function forbiddenResponse(message = 'Forbidden'): NextResponse {
  return NextResponse.json(
    { error: message, code: 'FORBIDDEN' },
    { status: 403 }
  );
}

/**
 * Create a standard 400 error response
 */
export function badRequestResponse(message: string): NextResponse {
  return NextResponse.json(
    { error: message, code: 'BAD_REQUEST' },
    { status: 400 }
  );
}

/**
 * Create a standard 404 error response
 */
export function notFoundResponse(resource: string): NextResponse {
  return NextResponse.json(
    { error: `${resource} not found`, code: 'NOT_FOUND' },
    { status: 404 }
  );
}

/**
 * Create a standard 500 error response
 */
export function serverErrorResponse(message = 'Internal server error'): NextResponse {
  return NextResponse.json(
    { error: message, code: 'INTERNAL_ERROR' },
    { status: 500 }
  );
}

/**
 * Generate a secure random API key using crypto.randomBytes
 */
export function generateApiKey(): string {
  // Generate 32 bytes of random data and convert to hex
  const randomBytes = crypto.randomBytes(32).toString('hex');
  return 'xdc_' + randomBytes;
}

/**
 * For dashboard-facing GET routes: auth is optional when the browser dashboard
 * calls the endpoint without an Authorization header. Programmatic clients
 * (anything sending Authorization) must still pass authenticateRequest.
 */
export function isDashboardReadRequest(req: NextRequest): boolean {
  return req.method === 'GET' && !req.headers.get('authorization');
}
