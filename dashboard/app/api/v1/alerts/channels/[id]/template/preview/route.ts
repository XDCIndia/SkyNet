/**
 * POST /api/v1/alerts/channels/[id]/template/preview (#1166)
 *
 * Render a template against a sample (or caller-supplied) alert for this
 * channel's escaping rules. Never delivers anything.
 *
 * Body: { body: string, vars?: Partial<placeholder values> }
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { ValidationError, withErrorHandling } from '@/lib/errors';
import {
  escapeKindForChannel,
  renderTemplate,
  SAMPLE_TEMPLATE_VARS,
  TEMPLATE_MAX_LENGTH,
  validateTemplate,
} from '@/lib/alert-template';
import { channelExists } from '@/lib/db/queries/alert-channel-ops';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ id: string }> };

const PreviewSchema = z.object({
  body: z.string().min(1).max(TEMPLATE_MAX_LENGTH),
  vars: z
    .object({
      node: z.string().max(200),
      severity: z.string().max(20),
      value: z.string().max(500),
      threshold: z.string().max(100),
      runbook_url: z.string().max(2048),
      dashboard_url: z.string().max(2048),
    })
    .partial()
    .optional(),
});

async function postHandler(request: NextRequest, ctx: Ctx) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const idParsed = z.string().uuid().safeParse((await ctx.params).id);
  if (!idParsed.success) {
    return NextResponse.json({ success: false, error: 'Invalid channel ID' }, { status: 400 });
  }
  const channel = await channelExists(idParsed.data);
  if (!channel) {
    return NextResponse.json({ success: false, error: 'Channel not found' }, { status: 404 });
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    throw new ValidationError('Invalid JSON body');
  }
  const parsed = PreviewSchema.safeParse(json);
  if (!parsed.success) {
    throw new ValidationError(
      'Validation failed',
      parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message, code: i.code }))
    );
  }
  const problem = validateTemplate(parsed.data.body);
  if (problem) throw new ValidationError(problem, [{ field: 'body', message: problem, code: 'custom' }]);

  const rendered = renderTemplate(
    parsed.data.body,
    { ...SAMPLE_TEMPLATE_VARS, ...parsed.data.vars },
    escapeKindForChannel(channel.channel_type)
  );
  return NextResponse.json({ success: true, data: { rendered } });
}

export const POST = (request: NextRequest, ctx: Ctx) => withErrorHandling(postHandler)(request, ctx);
