import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { handleUpdate } from '@/services/chatops-bot';

export async function POST(req: NextRequest) {
  // SECURITY (#977): fail CLOSED. This route previously only checked the
  // secret_token header when TELEGRAM_WEBHOOK_SECRET happened to be set,
  // which meant an unconfigured deployment (no secret, no bot token, no
  // chat id — the actual state of this feature) accepted and executed any
  // unauthenticated POST. Refuse to run at all until an operator configures
  // the secret.
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'ChatOps webhook not configured' }, { status: 503 });
  }

  // Timing-safe, equal-length comparison — mirrors
  // app/api/v1/maintenance/cleanup/route.ts.
  const provided = req.headers.get('x-telegram-bot-api-secret-token');
  const authorized =
    !!provided &&
    provided.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const update = await req.json();
    await handleUpdate(update);
    return NextResponse.json({ ok: true });
  } catch (e) {
    // Never echo internal error detail (e.g. raw SQL errors) to the caller.
    console.error('ChatOps webhook processing failed:', e);
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
}
