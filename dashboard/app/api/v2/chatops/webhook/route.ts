import { NextRequest, NextResponse } from 'next/server';
import { handleUpdate } from '@/services/chatops-bot';

export async function POST(req: NextRequest) {
  // When a webhook secret is configured (passed to Telegram's setWebhook as
  // secret_token), reject any request that doesn't echo it back. Opt-in so
  // deployments that haven't set the secret keep working.
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (webhookSecret && req.headers.get('x-telegram-bot-api-secret-token') !== webhookSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const update = await req.json();
    await handleUpdate(update);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 500 }
    );
  }
}
