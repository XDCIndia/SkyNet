import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, PUT, DELETE } from '@/app/api/v1/alerts/channels/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
  mockWithTransaction,
} from '@/lib/test-utils';

const validTelegram = {
  name: 'ops-telegram',
  channelType: 'telegram',
  config: { botToken: 'real-secret-token-1234', chatId: '353201749' },
  isActive: true,
};

const validEmail = {
  name: 'ops-email',
  channelType: 'email',
  config: {
    smtpHost: 'smtp.example.com',
    smtpPort: 587,
    username: 'alerts@example.com',
    password: 'super-secret-password',
    fromAddress: 'alerts@example.com',
    toAddresses: ['operator-a@example.com', 'operator-b@example.com'],
    useTls: true,
  },
  isActive: true,
};

const validWebhook = {
  name: 'ops-webhook',
  channelType: 'webhook',
  config: {
    url: 'https://hooks.example.com/incident',
    method: 'POST',
    headers: { 'X-Token': 'secret-header-value' },
    secret: 'hmac-shared-secret',
  },
  isActive: true,
};

describe('GET /api/v1/alerts/channels — auth required (#180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('GET', '/api/v1/alerts/channels');
    const res = await GET(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest('GET', '/api/v1/alerts/channels', {
      headers: { authorization: 'Bearer not-a-real-key' },
    });
    const res = await GET(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns channels with all sensitive fields redacted when authed', async () => {
    mockQuery.mockResolvedValue([
      {
        id: 'a',
        name: 'ops-telegram',
        channelType: 'telegram',
        config: validTelegram.config,
        isActive: true,
      },
      {
        id: 'b',
        name: 'ops-email',
        channelType: 'email',
        config: validEmail.config,
        isActive: true,
      },
      {
        id: 'c',
        name: 'ops-webhook',
        channelType: 'webhook',
        config: validWebhook.config,
        isActive: true,
      },
    ]);

    const req = createAuthenticatedRequest('GET', '/api/v1/alerts/channels');
    const res = await GET(req, {} as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    const text = JSON.stringify(body);

    // Bot token + chat ID redacted (the prior mask leaked the last 4 chars).
    expect(text).not.toContain('real-secret-token-1234');
    expect(text).not.toContain('353201749');
    // SMTP password + toAddresses + host + username redacted.
    expect(text).not.toContain('super-secret-password');
    expect(text).not.toContain('operator-a@example.com');
    expect(text).not.toContain('smtp.example.com');
    // Webhook URL + secret + header value redacted.
    expect(text).not.toContain('hooks.example.com');
    expect(text).not.toContain('hmac-shared-secret');
    expect(text).not.toContain('secret-header-value');
  });
});

describe('POST /api/v1/alerts/channels — auth required (#180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', '/api/v1/alerts/channels', {
      body: validTelegram,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('creates a channel when authed (returns 201 with masked config)', async () => {
    mockQuery.mockResolvedValue({
      id: 'new-id',
      name: 'ops-telegram',
      channelType: 'telegram',
      config: validTelegram.config,
      isActive: true,
      createdAt: new Date(),
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/alerts/channels', {
      body: validTelegram,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain('real-secret-token-1234');
  });
});

describe('PUT /api/v1/alerts/channels — auth required (#180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('PUT', '/api/v1/alerts/channels', {
      body: { id: 'some-id', isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/v1/alerts/channels — auth required (#180)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('DELETE', '/api/v1/alerts/channels?id=abc');
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('deletes the channel when authed', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      return fn(client);
    });

    const req = createAuthenticatedRequest('DELETE', '/api/v1/alerts/channels?id=abc');
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(200);
    expect(mockWithTransaction).toHaveBeenCalledOnce();
  });
});
