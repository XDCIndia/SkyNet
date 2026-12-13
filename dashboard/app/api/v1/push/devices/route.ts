import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import {
  pushOwnerKey,
  upsertPushDevice,
  deletePushDevice,
  listPushTokens,
} from '@/lib/db/queries/push-devices';

export const dynamic = 'force-dynamic';

// #1161: per-user Expo push token registry. Any authenticated caller manages
// only its own tokens (owner derived from the credential, never the body).
const TokenSchema = z.object({
  token: z.string().regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/, 'Not an Expo push token'),
});
const RegisterSchema = TokenSchema.extend({
  platform: z.enum(['ios', 'android', 'web', 'unknown']).default('unknown'),
});

async function owner(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return { error: authFailureResponse(auth) };
  const bearer = request.headers.get('authorization')?.split(' ')[1] ?? '';
  return { owner: pushOwnerKey(auth.rbacIdentity?.email, bearer) };
}

export async function GET(request: NextRequest) {
  const o = await owner(request);
  if (o.error) return o.error;
  const tokens = await listPushTokens(o.owner);
  return NextResponse.json({ devices: tokens.length });
}

export async function POST(request: NextRequest) {
  const o = await owner(request);
  if (o.error) return o.error;
  const parsed = RegisterSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' }, { status: 400 });
  }
  await upsertPushDevice(o.owner, parsed.data.token, parsed.data.platform);
  return NextResponse.json({ ok: true });
}

export async function DELETE(request: NextRequest) {
  const o = await owner(request);
  if (o.error) return o.error;
  const parsed = TokenSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' }, { status: 400 });
  }
  const removed = await deletePushDevice(o.owner, parsed.data.token);
  return NextResponse.json({ ok: true, removed });
}
