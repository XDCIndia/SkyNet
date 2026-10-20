/**
 * Official TypeScript SDK for the XDC SkyNet API (issue #670).
 *
 * Zero-dependency client (fetch-based, Node >= 18 / modern browsers):
 *
 *   import { SkyNetClient } from '@skynet/sdk';
 *
 *   const client = new SkyNetClient({
 *     baseUrl: 'https://skynet.example.com',
 *     apiKey: process.env.SKYNET_API_KEY,
 *     keyLabel: 'my-service', // opt-in usage self-metering
 *   });
 *
 *   const status = await client.getStatus();
 *   await client.close(); // flush any buffered usage events
 *
 * Usage self-metering: when `keyLabel` is set, every API call is buffered
 * as a usage event and periodically flushed to
 * POST /api/v1/developer/usage (see docs/API-USAGE-METERING.md). The label
 * is an attribution identifier — the raw API key is never sent as a label.
 */

export interface SkyNetClientOptions {
  /** Base URL of the SkyNet deployment, e.g. https://skynet.example.com */
  baseUrl: string;
  /** Bearer API key. Optional for public read endpoints. */
  apiKey?: string;
  /** Per-request timeout in milliseconds (default 10000). */
  timeoutMs?: number;
  /**
   * Opt-in usage self-metering label (API-key id / developer slug,
   * ^[a-zA-Z0-9_.:@-]{1,128}$). When set, calls are recorded and flushed to
   * the metering endpoint.
   */
  keyLabel?: string;
  /** Auto-flush the usage buffer after this many events (default 50). */
  meterFlushThreshold?: number;
  /** Custom fetch implementation (tests, proxies). Defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface UsageEvent {
  endpoint: string;
  method: string;
  statusCode: number;
  ok: boolean;
  latencyMs: number;
  ts: string;
}

export interface UsageIngestResult {
  accepted: number;
  rejected: number;
  storageReady: boolean;
}

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

export class SkyNetError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'SkyNetError';
  }
}

export class SkyNetClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly keyLabel?: string;
  private readonly meterFlushThreshold: number;
  private readonly fetchImpl: typeof fetch;
  private usageBuffer: UsageEvent[] = [];

  constructor(options: SkyNetClientOptions) {
    if (!options.baseUrl) throw new Error('SkyNetClient: baseUrl is required');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.keyLabel = options.keyLabel;
    this.meterFlushThreshold = options.meterFlushThreshold ?? 50;
    this.fetchImpl = options.fetch ?? ((...a) => fetch(...a));
  }

  // ── Core request helper ──────────────────────────────────────────────

  /** GET an API path and unwrap the { success, data } envelope. */
  async get<T = unknown>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  private async request<T>(method: string, path: string, body?: unknown, raw = false): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let status = 0;
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      status = res.status;
      const envelope = (await res.json().catch(() => null)) as ApiEnvelope<T> | null;
      if (!res.ok || envelope?.success === false) {
        throw new SkyNetError(
          envelope?.error ?? `SkyNet request failed (${res.status})`,
          res.status,
          envelope?.code
        );
      }
      if (raw) return envelope as T;
      return (envelope?.data ?? envelope) as T;
    } finally {
      clearTimeout(timer);
      this.recordUsage({
        endpoint: new URL(url).pathname,
        method,
        statusCode: status,
        ok: status > 0 && status < 400,
        latencyMs: Date.now() - startedAt,
        ts: new Date().toISOString(),
      });
    }
  }

  // ── Cursor pagination (#1151) ────────────────────────────────────────

  /**
   * Fetch one page of a cursor-paginated list route. Returns the rows and the
   * opaque `nextCursor` (null on the last page).
   */
  async getPage<T = unknown>(
    path: string,
    query: Record<string, string | number | undefined> = {}
  ): Promise<{ items: T[]; nextCursor: string | null }> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    const env = (await this.request<Record<string, any>>(
      'GET',
      `${path}${qs ? `${path.includes('?') ? '&' : '?'}${qs}` : ''}`,
      undefined,
      true
    )) ?? {};
    const rows = [env.data?.logs, env.data, env.incidents, env.nodes, env.groups].find(Array.isArray);
    const cursor = env.next_cursor ?? env.pagination?.next_cursor ?? env.data?.next_cursor ?? null;
    return { items: (rows ?? []) as T[], nextCursor: typeof cursor === 'string' ? cursor : null };
  }

  /** Follow `next_cursor` until exhausted, yielding every row. */
  async *paginate<T = unknown>(
    path: string,
    query: Record<string, string | number | undefined> = {}
  ): AsyncGenerator<T, void, undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.getPage<T>(path, { ...query, cursor });
      yield* page.items;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }

  // ── Usage self-metering (POST /api/v1/developer/usage) ───────────────

  private recordUsage(event: UsageEvent): void {
    if (!this.keyLabel) return;
    // Never meter calls to the metering endpoint itself.
    if (event.endpoint === '/api/v1/developer/usage') return;
    this.usageBuffer.push(event);
    if (this.usageBuffer.length >= this.meterFlushThreshold) {
      // Fire-and-forget: metering must never break the caller's request.
      void this.flushUsage().catch(() => undefined);
    }
  }

  /** Number of usage events currently buffered. */
  get pendingUsageEvents(): number {
    return this.usageBuffer.length;
  }

  /**
   * Flush buffered usage events to POST /api/v1/developer/usage.
   * Events are re-buffered when the flush fails. Requires an API key.
   */
  async flushUsage(): Promise<UsageIngestResult | null> {
    if (!this.keyLabel || this.usageBuffer.length === 0) return null;
    const events = this.usageBuffer.splice(0, this.usageBuffer.length);
    try {
      return await this.request<UsageIngestResult>('POST', '/api/v1/developer/usage', {
        events: events.map((e) => ({ keyLabel: this.keyLabel, ...e })),
      });
    } catch (err) {
      this.usageBuffer.unshift(...events);
      throw err;
    }
  }

  /** Flush any buffered usage events (best effort). */
  async close(): Promise<void> {
    await this.flushUsage().catch(() => undefined);
  }

  // ── Convenience endpoints ────────────────────────────────────────────

  /** GET /api/v1/status */
  getStatus<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/status');
  }

  /** GET /api/v1/widget/status — compact public { status, networks, updated_at }. */
  getWidgetStatus<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/widget/status');
  }

  /** GET /api/v1/widget/masternode/:address (API key with read permission). */
  getMasternodeWidget<T = unknown>(address: string): Promise<T> {
    return this.get<T>(`/api/v1/widget/masternode/${encodeURIComponent(address)}`);
  }

  /** GET /api/v1/widget/fleet (API key with read permission). */
  getFleetWidget<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/widget/fleet');
  }

  /** GET /api/v1/nodes */
  getNodes<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/nodes');
  }

  /** GET /api/v1/network/health */
  getNetworkHealth<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/network/health');
  }

  /**
   * GET /api/v1/developer/usage — per-key usage aggregates
   * (window: 1h | 24h | 7d | 30d; optional key-label filter).
   */
  getUsage<T = unknown>(window = '24h', key?: string): Promise<T> {
    const params = new URLSearchParams({ window });
    if (key) params.set('key', key);
    return this.get<T>(`/api/v1/developer/usage?${params.toString()}`);
  }

  /** GET /api/v1/nodes/:id */
  getNode<T = unknown>(id: string): Promise<T> {
    return this.get<T>(`/api/v1/nodes/${encodeURIComponent(id)}`);
  }

  /** GET /api/v1/alerts (requires an API key). */
  getAlerts<T = unknown>(query: { status?: string; severity?: string; limit?: number } = {}): Promise<T> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return this.get<T>(`/api/v1/alerts${qs ? `?${qs}` : ''}`);
  }

  /** GET /api/v1/masternodes/:address */
  getMasternode<T = unknown>(address: string): Promise<T> {
    return this.get<T>(`/api/v1/masternodes/${encodeURIComponent(address)}`);
  }

  /** GET /api/v1/consensus/epoch-status (epoch, progress, averageBlockTime). */
  getEpochStatus<T = unknown>(): Promise<T> {
    return this.get<T>('/api/v1/consensus/epoch-status');
  }
}
