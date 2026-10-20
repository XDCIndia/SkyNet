/**
 * GET /api/v1/reports/unsubscribe?token=...[&confirm=1] (#1168)
 *
 * Public by design: the signed token in the emailed link is the credential
 * (lib/report-unsubscribe.ts) and it can disable exactly one operator report
 * subscription. No login.
 *
 *   - Without confirm=1 the page only DESCRIBES the action and offers a
 *     confirm button, so mail scanners / link prefetchers that GET every URL
 *     in a message cannot unsubscribe anyone by accident.
 *   - With confirm=1 the subscription is disabled (idempotent).
 *   - Malformed, forged and unknown tokens all get the same generic page.
 *
 * GET only: a POST handler would need a write-route-auth-guard allowlist
 * entry; the confirm step makes GET-with-confirm safe enough here.
 */
import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { verifyUnsubscribeToken } from '@/lib/report-unsubscribe';
import { disableSubscription, findSubscriptionEmail } from '@/lib/db/queries/operator-report-subscriptions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(status: number, title: string, bodyHtml: string): NextResponse {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${esc(title)}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
    `<h1 style="font-size:1.25rem">${esc(title)}</h1>${bodyHtml}</body></html>`;
  return new NextResponse(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const notFound = () =>
  page(404, 'Link not valid', '<p>This unsubscribe link is not valid or has expired.</p>');

export async function GET(request: NextRequest) {
  const token = request.nextUrl.searchParams.get('token') ?? '';
  const confirm = request.nextUrl.searchParams.get('confirm') === '1';

  const id = verifyUnsubscribeToken(token);
  if (id === null) return notFound();

  try {
    if (!confirm) {
      const email = await findSubscriptionEmail(id);
      if (email === null) return notFound();
      return page(
        200,
        'Unsubscribe from SkyNet reports',
        `<p>You will stop receiving SkyNet operator reports at <strong>${esc(email)}</strong>.</p>` +
          `<form method="get" action="/api/v1/reports/unsubscribe">` +
          `<input type="hidden" name="token" value="${esc(token)}">` +
          `<input type="hidden" name="confirm" value="1">` +
          `<button type="submit" style="padding:.5rem 1rem">Confirm unsubscribe</button></form>`
      );
    }

    if (!(await disableSubscription(id))) return notFound();
    return page(200, 'You are unsubscribed', '<p>You will no longer receive SkyNet operator reports at this address.</p>');
  } catch (err) {
    logger.error('Report unsubscribe failed', err instanceof Error ? err : new Error(String(err)));
    return page(500, 'Something went wrong', '<p>Please try the link again later.</p>');
  }
}
