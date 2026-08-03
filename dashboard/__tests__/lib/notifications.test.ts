import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { sendTelegramAlert, sendWebhookAlert, shouldTriggerAlert, sendAlert } from '@/lib/notifications';

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('Telegram Notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_CHAT_ID = 'test-chat-id';
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
  });

  it('should send a Telegram message successfully', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 123 } }),
    });

    await sendTelegramAlert('test-bot-token', 'test-chat-id', 'Test alert message');

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.telegram.org/bottest-bot-token/sendMessage',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('test-chat-id'),
      })
    );
  });

  it('passes a 10s AbortSignal timeout so delivery cannot hang (#460)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true });

    await sendTelegramAlert('test-bot-token', 'test-chat-id', 'Test');

    const options = mockFetch.mock.calls[0][1];
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.signal.aborted).toBe(false);
  });

  it('should throw on Telegram API error', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      text: async () => 'Unauthorized',
    });

    await expect(
      sendTelegramAlert('bad-token', 'chat-id', 'msg')
    ).rejects.toThrow('Telegram API error');
  });

  it('should throw when bot token or chat ID is missing', async () => {
    // sendTelegramAlert falls back to env vars; clear them so the missing-config
    // branch actually runs.
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    await expect(
      sendTelegramAlert('', '', 'msg')
    ).rejects.toThrow('Missing Telegram configuration');
  });

  it('should use env vars as fallback', async () => {
    // #970: this test previously called sendTelegramAlert and asserted
    // nothing afterwards — it "passed" whether or not the fallback actually
    // worked. botToken/chatId are '' (falsy), so the function must fall
    // back to TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID (set in beforeEach)
    // rather than throwing 'Missing Telegram configuration' or delivering
    // to an empty destination.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 1 } }),
    });

    await sendTelegramAlert('', '', 'Test');

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.telegram.org/bottest-bot-token/sendMessage',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('test-chat-id'),
      })
    );
  });
});

describe('Webhook Notifications (#460)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the payload with a 10s AbortSignal timeout', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true });

    await sendWebhookAlert('https://hooks.example.com/alert', { foo: 'bar' });

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, options] = mockFetch.mock.calls[0];
    expect(url).toBe('https://hooks.example.com/alert');
    expect(options.method).toBe('POST');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(options.body)).toEqual({ foo: 'bar' });
  });

  it('throws on non-OK webhook responses', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, text: async () => 'nope' });

    await expect(
      sendWebhookAlert('https://hooks.example.com/alert', {})
    ).rejects.toThrow('Webhook error');
  });

  it('propagates abort/timeout errors from fetch', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'));

    await expect(
      sendWebhookAlert('https://hooks.example.com/alert', {})
    ).rejects.toThrow('timed out');
  });
});

describe('formatAlertMessage HTML escaping (#977)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_CHAT_ID = 'test-chat-id';
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
  });

  // Regression guard: an alert title (or type/node id) containing '<script>'
  // or '&' must never reach Telegram unescaped — parse_mode 'HTML' would
  // either reject the whole message (silently dropping the alert) or render
  // injected markup in an operator's chat. This fails against the pre-fix
  // formatAlertMessage(), which interpolated incident fields raw.
  it('escapes a <script> tag and a bare & in the incident title/type before sending', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });

    const incident = {
      id: 1,
      node_id: 'node-<b>1</b>',
      type: 'sync_stall & <script>alert(1)</script>',
      severity: 'critical' as const,
      title: '<script>alert(document.cookie)</script> Title & More',
      description: null,
      suggested_fix: null,
      status: 'active' as const,
      detected_at: new Date(),
      resolved_at: null,
      auto_detected: true,
    };

    const results = await sendAlert(incident, [{ type: 'telegram' as const }]);
    expect(results[0]?.success).toBe(true);

    const sentText = JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
    expect(sentText).not.toContain('<script>');
    expect(sentText).not.toContain('</script>');
    expect(sentText).toContain('&lt;script&gt;');
    expect(sentText).toContain('&amp;');
    // The literal <b> markup the code intends is preserved.
    expect(sentText).toContain('<b>Type:</b>');
  });
});

describe('shouldTriggerAlert', () => {
  it('should trigger if never triggered before', () => {
    expect(shouldTriggerAlert(null, 5)).toBe(true);
  });

  it('should not trigger within cooldown period', () => {
    const recentDate = new Date(Date.now() - 60_000); // 1 min ago
    expect(shouldTriggerAlert(recentDate, 5)).toBe(false); // 5 min cooldown
  });

  it('should trigger after cooldown expires', () => {
    const oldDate = new Date(Date.now() - 600_000); // 10 min ago
    expect(shouldTriggerAlert(oldDate, 5)).toBe(true); // 5 min cooldown
  });
});
