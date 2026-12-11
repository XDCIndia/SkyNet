/**
 * GET | PUT | DELETE /api/v1/alerts/channels/[id]/template (#1166)
 *
 * Per-channel firing/resolved message templates, with an optional per-rule
 * override (?ruleId=N on GET/DELETE, `ruleId` in the PUT body). No row means
 * the built-in text is used. Placeholders are a fixed set; unknown ones and
 * bodies over 2000 characters are rejected on save.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { ValidationError, withErrorHandling } from '@/lib/errors';
import {
  TEMPLATE_MAX_LENGTH,
  TEMPLATE_PLACEHOLDERS,
  validateTemplate,
} from '@/lib/alert-template';
import {
  channelExists,
  deleteTemplate,
  findTemplate,
  upsertChannelTemplate,
  upsertRuleTemplate,
} from '@/lib/db/queries/alert-channel-ops';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

const IdSchema = z.string().uuid();
const RuleIdSchema = z.coerce.number().int().positive();

const PutSchema = z.object({
  firingBody: z.string().min(1).max(TEMPLATE_MAX_LENGTH),
  resolvedBody: z.string().min(1).max(TEMPLATE_MAX_LENGTH),
  ruleId: z.number().int().positive().optional(),
});

async function resolveChannel(ctx: Ctx) {
  const id = IdSchema.safeParse((await ctx.params).id);
  if (!id.success) {
    return { error: NextResponse.json({ success: false, error: 'Invalid channel ID' }, { status: 400 }) };
  }
  const channel = await channelExists(id.data);
  if (!channel) {
    return { error: NextResponse.json({ success: false, error: 'Channel not found' }, { status: 404 }) };
  }
  return { channel };
}

function parseRuleId(request: NextRequest): number | null {
  const raw = new URL(request.url).searchParams.get('ruleId');
  if (raw === null) return null;
  const parsed = RuleIdSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError('ruleId must be a positive integer');
  return parsed.data;
}

async function getHandler(request: NextRequest, ctx: Ctx) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);

  const { channel, error } = await resolveChannel(ctx);
  if (error) return error;

  const ruleId = parseRuleId(request);
  const row = await findTemplate(channel.id, ruleId);
  // findTemplate falls back from a rule override to the channel template;
  // report which one actually answered.
  return NextResponse.json({
    success: true,
    data: {
      channelId: channel.id,
      custom: row !== null,
      scope: row ? (row.rule_id === null ? 'channel' : 'rule') : 'default',
      ruleId: row?.rule_id ?? null,
      firingBody: row?.firing_body ?? null,
      resolvedBody: row?.resolved_body ?? null,
      placeholders: TEMPLATE_PLACEHOLDERS,
      maxLength: TEMPLATE_MAX_LENGTH,
    },
  });
}

async function putHandler(request: NextRequest, ctx: Ctx) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { channel, error } = await resolveChannel(ctx);
  if (error) return error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ValidationError('Invalid JSON body');
  }
  const parsed = PutSchema.safeParse(body);
  if (!parsed.success) {
    throw new ValidationError(
      'Validation failed',
      parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message, code: i.code }))
    );
  }

  for (const field of ['firingBody', 'resolvedBody'] as const) {
    const problem = validateTemplate(parsed.data[field]);
    if (problem) {
      throw new ValidationError(problem, [{ field, message: problem, code: 'custom' }]);
    }
  }

  if (parsed.data.ruleId !== undefined) {
    await upsertRuleTemplate(channel.id, parsed.data.ruleId, parsed.data.firingBody, parsed.data.resolvedBody);
  } else {
    await upsertChannelTemplate(channel.id, parsed.data.firingBody, parsed.data.resolvedBody);
  }
  return NextResponse.json({ success: true });
}

async function deleteHandler(request: NextRequest, ctx: Ctx) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { channel, error } = await resolveChannel(ctx);
  if (error) return error;

  const removed = await deleteTemplate(channel.id, parseRuleId(request));
  return NextResponse.json({ success: true, removed });
}

export const GET = (request: NextRequest, ctx: Ctx) => withErrorHandling(getHandler)(request, ctx);
export const PUT = (request: NextRequest, ctx: Ctx) => withErrorHandling(putHandler)(request, ctx);
export const DELETE = (request: NextRequest, ctx: Ctx) => withErrorHandling(deleteHandler)(request, ctx);
