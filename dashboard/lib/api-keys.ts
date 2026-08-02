// Issue #975: single hashing implementation for node API keys
// (skynet.api_keys.key_hash).
//
// Every verification path — REST (lib/auth.ts), WebSocket (ws-server.ts),
// ethstats hello (lib/ethstats-auth.ts) — must hash a presented token
// through this one function so it always matches a row hashed by SQL
// (migrations 121 and 226 both use `encode(digest(key, 'sha256'), 'hex')`).
// One implementation, no parallel scheme to drift out of sync with the
// column it verifies against.
import crypto from 'crypto';

/**
 * SHA-256 hex digest of a plaintext node API key, matching the column
 * `skynet.api_keys.key_hash` (VARCHAR(64), populated by migrations 121/226
 * via Postgres `encode(digest(key, 'sha256'), 'hex')`).
 *
 * SHA-256 (a fast hash, not a slow KDF like bcrypt/argon2/scrypt) is
 * appropriate here: node API keys are high-entropy 256-bit random tokens
 * (see generateApiKey in lib/auth.ts), not user-chosen passwords, so there
 * is no feasible dictionary/brute-force attack against the hash even given
 * a full database dump — which is exactly the exposure hash-at-rest
 * defends against.
 */
export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key, 'utf8').digest('hex');
}
