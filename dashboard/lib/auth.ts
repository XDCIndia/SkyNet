import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';

export interface AuthResult {
  valid: boolean;
  nodeId?: string;
  permissions?: string[];
  error?: string;
}

/**
 * Authenticate a request using Bearer token from Authorization header
 * Validates against API_KEYS env var (comma-separated list)
 *
 * Fail-secure: if ENABLE_AUTH is unset and API_KEYS is empty, requests are
 * rejected with a clear error rather than silently granted full-admin
 * permissions. To run the dashboard with no auth (dev/local only), set
 * ENABLE_AUTH=false explicitly. See docs/03-architecture-decisions.md
 * ADR-002 and docs/security-findings/S-01-auth-fail-open.md.
 */
let warnedNoAuthConfig = false;
export async function authenticateRequest(req: NextRequest): Promise<AuthResult> {
  // Explicit dev opt-out — must be the literal string 'false'
  if (process.env.ENABLE_AUTH === 'false') {
    return { valid: true, permissions: ['*'] };
  }

  const authHeader = req.headers.get('authorization');
  if (!authHeader) {
    return { valid: false, error: 'Missing Authorization header' };
  }

  const [scheme, token] = authHeader.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return { valid: false, error: 'Invalid Authorization format. Use: Bearer <token>' };
  }

  // Get allowed API keys from env
  const apiKeysEnv = process.env.API_KEYS || '';
  const allowedKeys = apiKeysEnv.split(',').map(k => k.trim()).filter(Boolean);

  if (allowedKeys.length === 0) {
    // Fail-secure: no master keys configured AND no explicit ENABLE_AUTH=false
    // → reject. Surfaces the misconfiguration loudly instead of letting
    // unauthenticated traffic through with admin permissions.
    if (!warnedNoAuthConfig) {
      // eslint-disable-next-line no-console
      console.error('[auth] CRIT: API_KEYS is empty and ENABLE_AUTH is not "false". All authenticated routes will reject. Set API_KEYS for production or ENABLE_AUTH=false for dev.');
      warnedNoAuthConfig = true;
    }
    return { valid: false, error: 'Authentication not configured on this deployment' };
  }

  // Check if token is a valid master API key (timing-safe comparison)
  const tokenBuf = Buffer.from(token);
  const isValidMasterKey = allowedKeys.some(key => {
    const keyBuf = Buffer.from(key);
    if (tokenBuf.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(tokenBuf, keyBuf);
  });
  if (isValidMasterKey) {
    return { 
      valid: true, 
      permissions: ['*'] // Master keys have all permissions
    };
  }

  // Check if token is a node-specific API key in the database
  try {
    const { getPool } = await import('./db');
    const pool = getPool();
    const result = await pool.query(
      `SELECT node_id, permissions FROM skynet.api_keys 
       WHERE key = $1 AND is_active = true`,
      [token]
    );
    
    if (result.rows.length === 0) {
      return { valid: false, error: 'Invalid API key' };
    }

    // Update last_used_at
    await pool.query(
      `UPDATE skynet.api_keys SET last_used_at = NOW() WHERE key = $1`,
      [token]
    );

    return {
      valid: true,
      nodeId: result.rows[0].node_id,
      permissions: result.rows[0].permissions
    };
  } catch (error) {
    console.error('Auth DB error:', error);
    return { valid: false, error: 'Authentication service error' };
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
 * Create a standard 401 error response
 */
export function unauthorizedResponse(message = 'Unauthorized'): NextResponse {
  return NextResponse.json(
    { error: message, code: 'UNAUTHORIZED' },
    { status: 401 }
  );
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
 * For dashboard-facing GET routes: auth is optional.
 * Returns true for GET without auth header (dashboard calls) or when auth is disabled.
 */
export function isDashboardReadRequest(req: NextRequest): boolean {
  if (process.env.ENABLE_AUTH === 'false') return true;
  return req.method === 'GET' && !req.headers.get('authorization');
}
