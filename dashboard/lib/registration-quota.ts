// Quota + approval policy for unauthenticated POST /api/v1/nodes/register (#1173).
import { UNKNOWN_CLIENT_IP, UNTRUSTED_CLIENT_IP } from '@/lib/rate-limiter';

export interface RegistrationLimits {
  maxPerIp: number;
  maxPerEmail: number;
  maxPending: number;
  requireApproval: boolean;
}

function envInt(v: string | undefined, d: number): number {
  const n = parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : d;
}

export function registrationLimits(env: NodeJS.ProcessEnv = process.env): RegistrationLimits {
  return {
    maxPerIp: envInt(env.REGISTER_MAX_PER_IP, 20),
    maxPerEmail: envInt(env.REGISTER_MAX_PER_EMAIL, 10),
    maxPending: envInt(env.REGISTER_MAX_PENDING, 1000),
    // Default false: new registrations stay approved, so deploy changes no behaviour.
    requireApproval: env.REGISTRATION_REQUIRE_APPROVAL === 'true',
  };
}

type Q = (text: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * Returns a reason string when the registration must be refused (429
 * REGISTRATION_QUOTA), else null — and records the attempt. Call only for NEW
 * registrations; re-registration with a valid key is exempt.
 * An unresolvable client IP (no trusted proxy hops configured) skips the IP
 * bucket: otherwise every caller would share one counter.
 */
export async function checkAndRecordRegistration(
  q: Q,
  input: { ip: string; email?: string | null },
  limits: RegistrationLimits = registrationLimits(),
): Promise<string | null> {
  const email = input.email ? input.email.trim().toLowerCase() : null;
  const ipUsable = input.ip !== UNKNOWN_CLIENT_IP && input.ip !== UNTRUSTED_CLIENT_IP;
  const count = async (sql: string, p: unknown[]) => Number((await q(sql, p)).rows[0]?.n ?? 0);

  if (ipUsable) {
    const n = await count(
      `SELECT count(*) AS n FROM skynet.registration_attempts WHERE ip = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [input.ip],
    );
    if (n >= limits.maxPerIp) return `per-IP limit of ${limits.maxPerIp} registrations per 24h reached`;
  }
  if (email) {
    const n = await count(
      `SELECT count(*) AS n FROM skynet.registration_attempts WHERE email = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [email],
    );
    if (n >= limits.maxPerEmail) return `per-email limit of ${limits.maxPerEmail} registrations per 24h reached`;
  }
  if (limits.requireApproval) {
    const n = await count(`SELECT count(*) AS n FROM skynet.nodes WHERE registration_status = 'pending'`, []);
    if (n >= limits.maxPending) return `pending registration cap of ${limits.maxPending} reached`;
  }
  await q(`INSERT INTO skynet.registration_attempts (ip, email) VALUES ($1, $2)`, [input.ip, email]);
  return null;
}
