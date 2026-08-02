import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/chatops/webhook/route';
import { createMockRequest } from '@/lib/test-utils';

/**
 * #977: the ChatOps Telegram webhook previously only checked the
 * secret_token header when TELEGRAM_WEBHOOK_SECRET happened to be
 * configured — since no deployment actually sets it (no bot token, no chat
 * id, no webhook secret in .env/.env.example), the route accepted and ran
 * ANY unauthenticated POST body through handleUpdate(). Confirmed live: an
 * unauthenticated POST with no Telegram-related headers reached the DB
 * layer and echoed a raw SQL error back to the caller.
 *
 * These tests fail against the pre-fix route (it returns 200/500 for every
 * request regardless of the secret) and pass against the fixed route, which
 * fails CLOSED (503 with no secret configured) and does a timing-safe
 * equal-length comparison once one is.
 */

const SECRET = 'test_chatops_webhook_secret_977';

vi.mock('@/services/chatops-bot', () => ({
  handleUpdate: vi.fn().mockResolvedValue(undefined),
}));

import { handleUpdate } from '@/services/chatops-bot';

describe('/api/v2/chatops/webhook auth (#977)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
  });

  afterEach(() => {
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
  });

  it('POST → 503 when TELEGRAM_WEBHOOK_SECRET is not configured (fail closed)', async () => {
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: 'ChatOps webhook not configured' });
    // The unauthenticated caller must never reach the handler.
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it('POST → 503 even when a bearer/auth-shaped header is present but no secret is configured', async () => {
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        headers: { authorization: 'Bearer anything' },
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(503);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it('POST → 401 with a wrong secret token header', async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        headers: { 'x-telegram-bot-api-secret-token': 'wrong_secret_value_______977' },
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(401);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it('POST → 401 with no secret token header even though the env secret is set', async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(401);
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it('POST → 200 with the correct secret token header', async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        headers: { 'x-telegram-bot-api-secret-token': SECRET },
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(200);
    expect(handleUpdate).toHaveBeenCalledOnce();
  });

  it('POST → generic 500 with no exception detail when the handler throws', async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
    (handleUpdate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('column "block_number" does not exist')
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await POST(
      createMockRequest('POST', 'http://localhost/api/v2/chatops/webhook', {
        headers: { 'x-telegram-bot-api-secret-token': SECRET },
        body: { message: { text: '/status', chat: { id: 999999 } } },
      })
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Webhook processing failed' });
    expect(JSON.stringify(body)).not.toContain('block_number');
    consoleErrorSpy.mockRestore();
  });
});
