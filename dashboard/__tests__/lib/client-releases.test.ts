import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn().mockResolvedValue({ rows: [] });
const queryAll = vi.fn();
const getFleetClientVersions = vi.fn();
const deliverAlert = vi.fn();
vi.mock('@/lib/db', () => ({ query: (...a: unknown[]) => query(...a), queryAll: (...a: unknown[]) => queryAll(...a) }));
vi.mock('@/lib/client-cve-monitor', () => ({ getFleetClientVersions: (...a: unknown[]) => getFleetClientVersions(...a) }));
vi.mock('@/lib/alert-delivery', () => ({ deliverAlert: (...a: unknown[]) => deliverAlert(...a) }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import {
  countNodesBehind,
  DEFAULT_CLIENT_RELEASE_REPOS,
  fetchLatestRelease,
  getClientReleaseRepos,
  runClientReleaseCheck,
} from '@/lib/client-releases';

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { etag: 'W/"abc"' }, ...init });

describe('fetchLatestRelease', () => {
  it('returns the tag of a stable release', async () => {
    const f = vi.fn().mockResolvedValue(json({ tag_name: 'v2.6.8', published_at: '2026-10-01T00:00:00Z' }));
    expect(await fetchLatestRelease('XinFinOrg/XDPoSChain', { fetchImpl: f as any })).toEqual({
      kind: 'release', tag: 'v2.6.8', publishedAt: '2026-10-01T00:00:00Z', etag: 'W/"abc"',
    });
  });
  it('skips drafts and prereleases', async () => {
    for (const flag of [{ draft: true }, { prerelease: true }]) {
      const f = vi.fn().mockResolvedValue(json({ tag_name: 'v9.9.9', ...flag }));
      expect((await fetchLatestRelease('a/b', { fetchImpl: f as any })).kind).toBe('skipped');
    }
  });
  it('maps 403/429 to rate_limited, 304 to not_modified, failures to error', async () => {
    expect((await fetchLatestRelease('a/b', { fetchImpl: vi.fn().mockResolvedValue(new Response('', { status: 429 })) as any })).kind).toBe('rate_limited');
    expect((await fetchLatestRelease('a/b', { fetchImpl: vi.fn().mockResolvedValue(new Response('', { status: 403 })) as any })).kind).toBe('rate_limited');
    expect((await fetchLatestRelease('a/b', { fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 304 })) as any })).kind).toBe('not_modified');
    expect((await fetchLatestRelease('a/b', { fetchImpl: vi.fn().mockRejectedValue(new Error('boom')) as any })).kind).toBe('error');
    expect((await fetchLatestRelease('not a repo')).kind).toBe('error');
  });
  it('sends If-None-Match and bearer token', async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    await fetchLatestRelease('a/b', { etag: 'W/"x"', token: 't', fetchImpl: f as any });
    const h = (f.mock.calls[0]![1] as any).headers;
    expect(h['If-None-Match']).toBe('W/"x"');
    expect(h.Authorization).toBe('Bearer t');
  });
});

describe('getClientReleaseRepos', () => {
  it('tracks the verified default repos only', () => {
    expect(DEFAULT_CLIENT_RELEASE_REPOS).toEqual({
      xdc: 'XinFinOrg/XDPoSChain', geth: 'XDCIndia/go-ethereum', erigon: 'XDCIndia/erigon-xdc', reth: 'XDCIndia/reth',
    });
  });
  it('uses defaults, accepts a valid JSON override, ignores garbage', () => {
    expect(getClientReleaseRepos(undefined)).toBe(DEFAULT_CLIENT_RELEASE_REPOS);
    expect(getClientReleaseRepos('{"xdc":"me/fork"}')).toEqual({ xdc: 'me/fork' });
    expect(getClientReleaseRepos('nope')).toBe(DEFAULT_CLIENT_RELEASE_REPOS);
    expect(getClientReleaseRepos('{"xdc":"../evil"}')).toBe(DEFAULT_CLIENT_RELEASE_REPOS);
  });
});

describe('countNodesBehind', () => {
  const n = (v: string | null, t = 'xdc') => ({ node_id: 'x', node_name: 'x', client_type: t, client_version: v });
  it('counts older versions and treats unknown versions as not behind', () => {
    expect(countNodesBehind([n('XDC/v2.6.0-stable/linux'), n('XDC/v2.6.8-stable/linux'), n(null), n('garbage')], 'xdc', 'v2.6.8')).toBe(1);
  });
});

describe('runClientReleaseCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLIENT_RELEASE_REPOS = '{"xdc":"XinFinOrg/XDPoSChain"}';
    getFleetClientVersions.mockResolvedValue([]);
    deliverAlert.mockResolvedValue({ success: true, channelsAttempted: 1, channelsSucceeded: 1 });
    query.mockResolvedValue({ rows: [] });
  });
  const f = (tag: string) => vi.fn().mockResolvedValue(json({ tag_name: tag })) as any;

  it('baselines silently on first observation', async () => {
    queryAll.mockResolvedValueOnce([]);
    const s = await runClientReleaseCheck({ fetchImpl: f('v2.6.8') });
    expect(s).toMatchObject({ checked: 1, updated: 1, alerted: 0 });
    expect(deliverAlert).not.toHaveBeenCalled();
  });

  it('alerts once for a new release, then dedupes', async () => {
    queryAll.mockResolvedValueOnce([{ client: 'xdc', latest_tag: 'v2.6.8', etag: null, notified_tag: 'v2.6.8' }]);
    expect((await runClientReleaseCheck({ fetchImpl: f('v2.7.0') })).alerted).toBe(1);
    expect(deliverAlert).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.some((c) => String(c[0]).includes('SET notified_tag'))).toBe(true);

    queryAll.mockResolvedValueOnce([{ client: 'xdc', latest_tag: 'v2.7.0', etag: null, notified_tag: 'v2.7.0' }]);
    expect((await runClientReleaseCheck({ fetchImpl: f('v2.7.0') })).alerted).toBe(0);
    expect(deliverAlert).toHaveBeenCalledTimes(1);
  });

  it('keeps the old row when the fetch fails and stops on rate limit', async () => {
    queryAll.mockResolvedValue([{ client: 'xdc', latest_tag: 'v2.6.8', etag: null, notified_tag: 'v2.6.8' }]);
    await runClientReleaseCheck({ fetchImpl: vi.fn().mockRejectedValue(new Error('down')) as any });
    expect(query).not.toHaveBeenCalled();
    const s = await runClientReleaseCheck({ fetchImpl: vi.fn().mockResolvedValue(new Response('', { status: 429 })) as any });
    expect(s.stoppedByRateLimit).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('retries the alert next tick when no channel delivered', async () => {
    queryAll.mockResolvedValueOnce([{ client: 'xdc', latest_tag: 'v2.6.8', etag: null, notified_tag: 'v2.6.8' }]);
    deliverAlert.mockResolvedValueOnce({ success: false, channelsAttempted: 0, channelsSucceeded: 0 });
    expect((await runClientReleaseCheck({ fetchImpl: f('v2.7.0') })).alerted).toBe(0);
    expect(query.mock.calls.some((c) => String(c[0]).includes('SET notified_tag'))).toBe(false);
  });
});
