import { NextRequest, NextResponse } from 'next/server';
import { queryAll, queryOne, withTransaction } from '@/lib/db';
import { withErrorHandling, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { webhookUrlValidationError } from '@/lib/public-host';
import { z } from 'zod';
import { EmailConfigSchema } from '@/lib/alert-email-config';

// All supported channel types (#497 added slack/discord/pagerduty/opsgenie,
// #637 added oncall_schedule)
const CHANNEL_TYPES = ['telegram', 'email', 'webhook', 'slack', 'discord', 'pagerduty', 'opsgenie', 'oncall_schedule', 'push'] as const;

// Query params schema
const AlertChannelsQuerySchema = z.object({
  channelType: z.enum(CHANNEL_TYPES).optional(),
  isActive: z.coerce.boolean().optional(),
});

// Telegram config schema
const TelegramConfigSchema = z.object({
  botToken: z.string().min(1),
  chatId: z.string().min(1),
});

// Webhook config schema
const WebhookConfigSchema = z.object({
  url: z.string().url(),
  method: z.enum(['POST', 'PUT']).default('POST'),
  headers: z.record(z.string()).optional(),
  secret: z.string().optional(),
});

// Slack incoming webhook config (#497)
const SlackConfigSchema = z.object({
  webhookUrl: z.string().url(),
  channel: z.string().max(100).optional(),
  username: z.string().max(100).optional(),
});

// Discord webhook config (#497)
const DiscordConfigSchema = z.object({
  webhookUrl: z.string().url(),
  username: z.string().max(100).optional(),
});

// PagerDuty Events API v2 config (#497)
const PagerDutyConfigSchema = z.object({
  routingKey: z.string().min(1),
});

// OpsGenie v2 alerts API config (#497)
const OpsGenieConfigSchema = z.object({
  apiKey: z.string().min(1),
  region: z.enum(['us', 'eu']).default('us'),
});

// On-call schedule routing config (#637): the active rotation member is
// resolved at fire time and the alert forwarded to their contact target.
const OnCallScheduleConfigSchema = z.object({
  scheduleId: z.number().int().min(1),
});

// Mobile push (#1161): optional owner filter, default = all registered devices.
const PushConfigSchema = z.object({ owner: z.string().max(200).optional() }).strict();

// Alert channel schema
const AlertChannelSchema = z.object({
  name: z.string().min(1).max(100),
  channelType: z.enum(CHANNEL_TYPES),
  config: z.union([
    TelegramConfigSchema,
    EmailConfigSchema,
    WebhookConfigSchema,
    SlackConfigSchema,
    DiscordConfigSchema,
    PagerDutyConfigSchema,
    OpsGenieConfigSchema,
    OnCallScheduleConfigSchema,
    PushConfigSchema,
  ]),
  // Per-channel severity gate (#497): only alerts at or above this severity
  // are delivered to the channel. Default 'info' = everything.
  minSeverity: z.enum(['critical', 'warning', 'info']).optional(),
  isActive: z.boolean().default(true),
});

/**
 * #460 — save-time SSRF guard for webhook channel configs. The dashboard
 * server POSTs alert payloads to operator-supplied URLs; without validation
 * this is a blind SSRF primitive (http://169.254.169.254/, http://127.0.0.1/…).
 * Throws ValidationError (400) on rejection.
 */
function assertWebhookConfigSafe(channelType: string, config: unknown): void {
  if (channelType !== 'webhook') return;
  const url = (config as { url?: unknown })?.url;
  if (typeof url !== 'string') return; // zod schema already enforces presence
  const reason = webhookUrlValidationError(url);
  if (reason) {
    throw new ValidationError(`Webhook URL rejected: ${reason}`, [
      { field: 'config.url', message: reason, code: 'custom' },
    ]);
  }
}

/**
 * GET /api/v1/alerts/channels
 * List alert notification channels
 * Requires authentication (#180): channels expose alert delivery targets — bot
 * tokens, email recipients, webhook URLs — which are sensitive even in masked
 * form. Public enumeration would allow attackers to map alerting infrastructure
 * and target individual operators.
 */
async function getHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }

  const { searchParams } = new URL(request.url);
  
  const params = AlertChannelsQuerySchema.parse({
    channelType: searchParams.get('channelType') || undefined,
    isActive: searchParams.get('isActive') ? searchParams.get('isActive') === 'true' : undefined,
  });

  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.channelType) {
    conditions.push(`channel_type = $${paramIndex++}`);
    values.push(params.channelType);
  }

  if (params.isActive !== undefined) {
    conditions.push(`is_active = $${paramIndex++}`);
    values.push(params.isActive);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // min_severity comes from migration 102 — fall back to the pre-migration
  // column list when it hasn't been applied yet.
  // consecutive_failures / last_error / paused_at come from migration 245
  // (#1165); the same fallback chain covers a database that lacks them.
  let channels;
  try {
    channels = await queryAll(`
      SELECT
        id,
        name,
        channel_type as "channelType",
        config,
        min_severity as "minSeverity",
        is_active as "isActive",
        consecutive_failures as "consecutiveFailures",
        last_error as "lastError",
        last_failure_at as "lastFailureAt",
        paused_at as "pausedAt",
        created_at as "createdAt",
        updated_at as "updatedAt"
      FROM skynet.alert_channels
      ${whereClause}
      ORDER BY created_at DESC
    `, values);
  } catch (healthErr: any) {
    if (!/consecutive_failures|last_error|last_failure_at|paused_at|min_severity/.test(healthErr?.message ?? '')) throw healthErr;
    try {
      channels = await queryAll(`
      SELECT
        id,
        name,
        channel_type as "channelType",
        config,
        min_severity as "minSeverity",
        is_active as "isActive",
        created_at as "createdAt",
        updated_at as "updatedAt"
      FROM skynet.alert_channels
      ${whereClause}
      ORDER BY created_at DESC
    `, values);
    } catch (err: any) {
    if (!err?.message?.includes('min_severity')) throw err;
    channels = await queryAll(`
      SELECT
        id,
        name,
        channel_type as "channelType",
        config,
        is_active as "isActive",
        created_at as "createdAt",
        updated_at as "updatedAt"
      FROM skynet.alert_channels
      ${whereClause}
      ORDER BY created_at DESC
    `, values);
    }
  }

  // Mask sensitive config values
  const sanitizedChannels = channels.map(channel => ({
    ...channel,
    config: maskConfig(channel.config, channel.channelType),
  }));

  return NextResponse.json({
    success: true,
    data: sanitizedChannels,
  });
}

function maskConfig(config: any, channelType: string): any {
  const masked = { ...config };
  switch (channelType) {
    case 'telegram':
      // Don't expose any portion of bot tokens or chat IDs (#180 — prior mask
      // leaked last 4 chars, enough to fingerprint a known token).
      masked.botToken = config.botToken ? '••••••••' : '';
      masked.chatId = config.chatId ? '••••••••' : '';
      break;
    case 'email':
      masked.password = config.password ? '••••••••' : '';
      // toAddresses is PII (operator email list) — redact for response payload.
      masked.toAddresses = Array.isArray(config.toAddresses)
        ? config.toAddresses.map(() => '••••@••••')
        : [];
      // SMTP host / username are infrastructure disclosure.
      masked.smtpHost = config.smtpHost ? '••••' : '';
      masked.username = config.username ? '••••' : '';
      break;
    case 'webhook':
      masked.secret = config.secret ? '••••••••' : '';
      // Webhook URL + headers reveal where alerts are routed.
      masked.url = config.url ? '••••' : '';
      if (masked.headers && typeof masked.headers === 'object') {
        masked.headers = Object.fromEntries(
          Object.keys(masked.headers).map(k => [k, '••••'])
        );
      }
      break;
    case 'slack':
    case 'discord':
      // Webhook URLs are bearer secrets — anyone holding one can post.
      masked.webhookUrl = config.webhookUrl ? '••••' : '';
      break;
    case 'pagerduty':
      masked.routingKey = config.routingKey ? '••••••••' : '';
      break;
    case 'opsgenie':
      masked.apiKey = config.apiKey ? '••••••••' : '';
      break;
  }
  return masked;
}

/**
 * POST /api/v1/alerts/channels
 * Create a new alert notification channel
 * Requires authentication (#180).
 */
async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await request.json();
  const validated = AlertChannelSchema.parse(body);
  assertWebhookConfigSafe(validated.channelType, validated.config);

  // min_severity (migration 102) is only referenced when explicitly provided,
  // so channel creation still works against a pre-migration database.
  const result = validated.minSeverity !== undefined
    ? await queryOne(
        `INSERT INTO skynet.alert_channels
         (name, channel_type, config, is_active, min_severity)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, channel_type as "channelType", config, min_severity as "minSeverity", is_active as "isActive", created_at as "createdAt"`,
        [validated.name, validated.channelType, JSON.stringify(validated.config), validated.isActive, validated.minSeverity]
      )
    : await queryOne(
        `INSERT INTO skynet.alert_channels
         (name, channel_type, config, is_active)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, channel_type as "channelType", config, is_active as "isActive", created_at as "createdAt"`,
        [validated.name, validated.channelType, JSON.stringify(validated.config), validated.isActive]
      );

  return NextResponse.json({
    success: true,
    data: {
      ...result,
      config: maskConfig(result.config, result.channelType),
    },
  }, { status: 201 });
}

/**
 * PUT /api/v1/alerts/channels
 * Update an existing alert channel
 * Requires authentication (#180).
 */
async function putHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const body = await request.json();
  const { id, ...updates } = body;

  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Channel ID is required' },
      { status: 400 }
    );
  }

  const validated = AlertChannelSchema.partial().parse(updates);

  // #460 — SSRF guard on config updates too. Only webhook configs carry a
  // `url` key, so validate whenever a new config contains one, independent of
  // whether channelType is included in this PUT body.
  if (validated.config !== undefined) {
    assertWebhookConfigSafe('webhook', validated.config);
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (validated.name !== undefined) {
    fields.push(`name = $${paramIndex++}`);
    values.push(validated.name);
  }
  if (validated.channelType !== undefined) {
    fields.push(`channel_type = $${paramIndex++}`);
    values.push(validated.channelType);
  }
  if (validated.config !== undefined) {
    fields.push(`config = $${paramIndex++}`);
    values.push(JSON.stringify(validated.config));
  }
  if (validated.isActive !== undefined) {
    fields.push(`is_active = $${paramIndex++}`);
    values.push(validated.isActive);
  }
  if (validated.minSeverity !== undefined) {
    fields.push(`min_severity = $${paramIndex++}`);
    values.push(validated.minSeverity);
  }

  fields.push(`updated_at = NOW()`);
  values.push(id);

  const result = await queryOne(
    `UPDATE skynet.alert_channels SET ${fields.join(', ')} WHERE id = $${paramIndex} 
     RETURNING id, name, channel_type as "channelType", config, is_active as "isActive", updated_at as "updatedAt"`,
    values
  );

  if (!result) {
    return NextResponse.json(
      { success: false, error: 'Channel not found' },
      { status: 404 }
    );
  }

  return NextResponse.json({
    success: true,
    data: {
      ...result,
      config: maskConfig(result.config, result.channelType),
    },
  });
}

/**
 * DELETE /api/v1/alerts/channels
 * Delete an alert channel
 * Requires authentication (#180): unauth deletion is denial-of-service on
 * observability — silently stops alerts from firing.
 */
async function deleteHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id) {
    return NextResponse.json(
      { success: false, error: 'Channel ID is required' },
      { status: 400 }
    );
  }

  await withTransaction(async (client) => {
    // Remove from junction table first
    await client.query('DELETE FROM skynet.alert_rule_channels WHERE channel_id = $1', [id]);
    // Delete channel
    await client.query('DELETE FROM skynet.alert_channels WHERE id = $1', [id]);
  });

  return NextResponse.json({
    success: true,
    message: 'Alert channel deleted',
  });
}

export const GET = withErrorHandling(getHandler);
export const POST = withErrorHandling(postHandler);
export const PUT = withErrorHandling(putHandler);
export const DELETE = withErrorHandling(deleteHandler);
