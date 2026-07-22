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
    // In non-production, still require a token but accept any non-empty value
    // so contributors can run locally without setting API_KEYS at all.
    return { valid: true, permissions: ['*'] };
  }

  // Check if token is a valid master API key (timing-safe comparison)
  const tokenBuf = Buffer.from(token);
  const isValidMasterKey = allowedKeys.some((key: string) => {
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

  // Check if token is a node-specific API key in the database.
  // Keys are stored hashed (key_hash, migration 034); the plaintext `key`
  // column only remains for rows created before that migration, so we
  // match hash first and fall back to plaintext for legacy rows.
  try {
    const { getPool } = await import('./db');
    const pool = getPool();
    const tokenHash = hashApiKey(token);
    const result = await pool.query(
      `SELECT node_id, permissions FROM skynet.api_keys
       WHERE (key_hash = $1 OR key = $2) AND is_active = true`,
      [tokenHash, token]
    );

    if (result.rows.length === 0) {
      return { valid: false, error: 'Invalid API key' };
    }

    // Update last_used_at
    await pool.query(
      `UPDATE skynet.api_keys SET last_used_at = NOW() WHERE key_hash = $1 OR key = $2`,
      [tokenHash, token]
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
 * SHA-256 hex digest of an API key — this is what we store at rest.
 * The plaintext key is only ever returned once, at issuance.
 */
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * For dashboard-facing GET routes: auth is optional when the browser dashboard
 * calls the endpoint without an Authorization header. Programmatic clients
 * (anything sending Authorization) must still pass authenticateRequest.
 */
export function isDashboardReadRequest(req: NextRequest): boolean {
  return req.method === 'GET' && !req.headers.get('authorization');
}
