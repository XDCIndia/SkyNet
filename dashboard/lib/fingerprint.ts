/**
 * Extract the IP component from a node fingerprint.
 * Observed formats: `coinbase@IP:client:network` and bare `@IP`.
 * Returns null when the fingerprint carries no usable IP.
 *
 * Lives in lib/ (not the identify route module) because Next.js route files
 * may only export route fields — a helper export fails route type
 * validation (#658).
 */
export function extractFingerprintIp(fingerprint: string): string | null {
  const at = fingerprint.indexOf('@');
  if (at === -1) return null;
  const afterAt = fingerprint.slice(at + 1);
  if (!afterAt) return null;
  // Strip a trailing `:client:network` pair when present.
  const ip = afterAt.replace(/:[^:]*:[^:]*$/, '');
  return ip || null;
}
