/**
 * Canonical app origin (#1072).
 *
 * Next.js resolves file-convention metadata images (e.g.
 * app/validator/[address]/scorecard/opengraph-image.tsx) to absolute URLs
 * using the root layout's `metadata.metadataBase`. Without it, Next falls
 * back to `http://localhost:<port>`, which social crawlers (X, LinkedIn,
 * WhatsApp) cannot fetch in production — the og:image / twitter:image tags
 * pointed at localhost instead of the public site.
 *
 * NEXT_PUBLIC_APP_URL is the existing convention for the canonical app
 * origin — see lib/csrf.ts's ALLOWED_ORIGINS and the declaration in
 * lib/env.ts — and is set in production. The localhost fallback here only
 * ever applies in local dev, where NEXT_PUBLIC_APP_URL is typically unset.
 */
export function getAppUrl(): URL {
  return new URL(process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3005');
}

/**
 * Public base URL for links embedded in outbound notifications (#1172), or
 * null when none is configured. Unlike getAppUrl() there is deliberately no
 * fallback host: a notification must omit its dashboard link rather than
 * point at a wrong one. DASHBOARD_URL wins (existing notification convention),
 * then NEXT_PUBLIC_APP_URL. http(s) only.
 */
export function getPublicBaseUrl(): string | null {
  const raw = (process.env.DASHBOARD_URL || process.env.NEXT_PUBLIC_APP_URL || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Deep link to the node page (when nodeId is known) or the alerts page; null without a base URL. */
export function buildAlertDeepLink(nodeId?: string | null): string | null {
  const base = getPublicBaseUrl();
  if (!base) return null;
  return nodeId ? `${base}/nodes/${encodeURIComponent(nodeId)}` : `${base}/alerts`;
}
