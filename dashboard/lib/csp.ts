/**
 * Content-Security-Policy construction (Issue #459).
 *
 * Production uses a per-request nonce + 'strict-dynamic' instead of
 * 'unsafe-inline': Next.js parses the nonce out of the CSP header that
 * middleware sets on the *request* and applies it to every framework script
 * it renders, so no 'unsafe-inline' is needed. (Verified: the app ships no
 * inline scripts — no dangerouslySetInnerHTML, no next/script usage.)
 *
 * Dev keeps 'unsafe-inline'/'unsafe-eval' because React Fast Refresh
 * requires eval; production has no eval callers.
 */

/**
 * Cryptographically random, base64-encoded CSP nonce.
 * Uses Web Crypto (available in both the Edge middleware runtime and Node).
 */
export function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary);
}

/**
 * Build the Content-Security-Policy header value.
 *
 * @param nonce per-request nonce for script-src (production only; ignored in
 *              dev, where Fast Refresh needs 'unsafe-eval')
 */
export function buildCspHeader(nonce: string): string {
  const scriptSrc =
    process.env.NODE_ENV === 'production'
      ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";

  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "media-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ].join('; ');
}
