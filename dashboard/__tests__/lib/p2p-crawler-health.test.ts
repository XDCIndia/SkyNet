/**
 * #1132: crawler self-monitor check, census unmeasured state, default-off job.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { mockQuery } from '@/lib/test-utils';
import { crawlerStatus, getP2pCrawlerHealth } from '@/lib/self-monitor';

vi.mock('@/lib/auth', () => ({
  isDashboardReadRequest: () => true,
  authenticateRequest: vi.fn(),
  unauthorizedResponse: vi.fn(),
  serverErrorResponse: vi.fn(),
}));

describe('crawlerStatus', () => {
  it('is unknown when disabled', () => {
    expect(crawlerStatus(false, null)).toBe('unknown');
    expect(crawlerStatus(false, 999999)).toBe('unknown');
  });
  it('degrades when enabled with no or stale pongs', () => {
    expect(crawlerStatus(true, null)).toBe('degraded');
    expect(crawlerStatus(true, 31 * 60, 30)).toBe('degraded');
    expect(crawlerStatus(true, 5 * 60, 30)).toBe('up');
  });
});

describe('getP2pCrawlerHealth', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });
  afterEach(() => {
    delete process.env.JOB_P2P_CRAWLER_ENABLED;
  });

  it('is unmeasured and runs no query when the crawler is disabled', async () => {
    const h = await getP2pCrawlerHealth();
    expect(h).toMatchObject({ enabled: false, measured: false, status: 'unknown' });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('degrades when enabled and no peer was ever seen', async () => {
    process.env.JOB_P2P_CRAWLER_ENABLED = 'true';
    mockQuery.mockResolvedValue({ rows: [{ last_success: null, alive: 0 }] });
    expect(await getP2pCrawlerHealth()).toMatchObject({ measured: true, status: 'degraded' });
  });

  it('is up with a fresh pong', async () => {
    process.env.JOB_P2P_CRAWLER_ENABLED = 'true';
    mockQuery.mockResolvedValue({ rows: [{ last_success: new Date().toISOString(), alive: 12 }] });
    expect(await getP2pCrawlerHealth()).toMatchObject({ status: 'up', peersAlive: 12 });
  });

  it('is unknown (not degraded) when the table query fails', async () => {
    process.env.JOB_P2P_CRAWLER_ENABLED = 'true';
    mockQuery.mockRejectedValue(new Error('relation does not exist'));
    expect(await getP2pCrawlerHealth()).toMatchObject({ measured: false, status: 'unknown' });
  });
});

describe('census route unmeasured', () => {
  it('reports unmeasured when p2p_peers is empty', async () => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [{ total: 0 }] });
    const { GET } = await import('@/app/api/v1/peers/census/route');
    const res = await GET(new Request('http://x/api/v1/peers/census') as any);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, measured: false, status: 'unmeasured', count: 0 });
  });
});

describe('P2pCrawler job registration', () => {
  it('is registered, default off, and not named Cron*', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../services/background-jobs.ts'), 'utf-8');
    expect(src).toMatch(/name: 'P2pCrawler',\s*\n\s*enabled: process\.env\.JOB_P2P_CRAWLER_ENABLED === 'true'/);
  });
});
