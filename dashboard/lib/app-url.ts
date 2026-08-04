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
