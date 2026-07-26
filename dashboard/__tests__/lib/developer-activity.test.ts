/**
 * Unit tests for developer-activity ingestion (issue #757).
 *
 * The aggregation and bot-filtering logic is pure; the GitHub scan is tested
 * with an injected fetch implementation so no network access is needed.
 */

import { describe, it, expect } from 'vitest';
import {
  aggregateCommits,
  collectDeveloperActivity,
  isBotAuthor,
  type CommitRecord,
} from '@/lib/developer-activity';

describe('isBotAuthor (#757)', () => {
  it('flags GitHub bot logins', () => {
    expect(isBotAuthor('dependabot[bot]')).toBe(true);
    expect(isBotAuthor('github-actions[bot]')).toBe(true);
    expect(isBotAuthor('Renovate[Bot]')).toBe(true);
  });

  it('flags common bot email local-parts', () => {
    expect(isBotAuthor('dependabot@users.noreply.github.com')).toBe(true);
    expect(isBotAuthor('renovate@example.com')).toBe(true);
  });

  it('does not flag human identities', () => {
    expect(isBotAuthor('alice')).toBe(false);
    expect(isBotAuthor('bob@example.com')).toBe(false);
    expect(isBotAuthor('robotics-fan')).toBe(false);
  });
});

describe('aggregateCommits (#757)', () => {
  const commits: CommitRecord[] = [
    { repo: 'SkyNet', author: 'Alice', committedAt: '2026-07-26T01:00:00Z' },
    { repo: 'SkyNet', author: 'alice', committedAt: '2026-07-26T02:00:00Z' },
    { repo: 'SkyNet', author: 'bob@example.com', committedAt: '2026-07-26T03:00:00Z' },
    { repo: 'xdc-node-setup', author: 'dependabot[bot]', committedAt: '2026-07-26T04:00:00Z' },
    { repo: 'xdc-node-setup', author: null, committedAt: '2026-07-26T05:00:00Z' },
  ];

  it('counts every commit, including bot and anonymous ones', () => {
    expect(aggregateCommits('XDCIndia', commits, 5).commits).toBe(5);
  });

  it('counts distinct non-bot authors case-insensitively', () => {
    const summary = aggregateCommits('XDCIndia', commits, 5);
    // Alice/alice dedupe to one; bob is the second; the bot and null are excluded.
    expect(summary.activeDevelopers).toBe(2);
  });

  it('reports repos tracked vs repos with commits', () => {
    const summary = aggregateCommits('XDCIndia', commits, 5);
    expect(summary.reposTracked).toBe(5);
    expect(summary.reposActive).toBe(2);
    expect(summary.org).toBe('XDCIndia');
  });

  it('handles an empty window', () => {
    const summary = aggregateCommits('XDCIndia', [], 3);
    expect(summary).toEqual({
      org: 'XDCIndia',
      commits: 0,
      activeDevelopers: 0,
      reposTracked: 3,
      reposActive: 0,
    });
  });
});

describe('collectDeveloperActivity (#757)', () => {
  function makeFetch(routes: Record<string, unknown>): typeof fetch {
    return (async (input: any) => {
      const url = String(input);
      for (const [fragment, body] of Object.entries(routes)) {
        if (url.includes(fragment)) {
          if (body instanceof Error) {
            return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) } as any;
          }
          return { ok: true, json: async () => body } as any;
        }
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
  }

  it('aggregates commits across org repos', async () => {
    const fetchImpl = makeFetch({
      '/orgs/XDCIndia/repos': [
        { name: 'SkyNet', fork: false, archived: false },
        { name: 'forked', fork: true, archived: false },
        { name: 'old', fork: false, archived: true },
      ],
      '/repos/XDCIndia/SkyNet/commits': [
        {
          author: { login: 'alice' },
          commit: { committer: { date: '2026-07-26T01:00:00Z' } },
        },
        {
          author: null,
          commit: { author: { email: 'bob@example.com' }, committer: { date: '2026-07-26T02:00:00Z' } },
        },
      ],
    });

    const summary = await collectDeveloperActivity('XDCIndia', '2026-07-25T00:00:00Z', { fetchImpl });
    // Forks and archived repos are excluded from tracking.
    expect(summary.reposTracked).toBe(1);
    expect(summary.commits).toBe(2);
    expect(summary.activeDevelopers).toBe(2);
    expect(summary.reposActive).toBe(1);
  });

  it('skips repos that fail instead of failing the whole snapshot', async () => {
    const fetchImpl = makeFetch({
      '/orgs/XDCIndia/repos': [
        { name: 'good', fork: false, archived: false },
        { name: 'bad', fork: false, archived: false },
      ],
      '/repos/XDCIndia/good/commits': [
        { author: { login: 'alice' }, commit: { committer: { date: '2026-07-26T01:00:00Z' } } },
      ],
      '/repos/XDCIndia/bad/commits': new Error('gone'),
    });

    const summary = await collectDeveloperActivity('XDCIndia', '2026-07-25T00:00:00Z', { fetchImpl });
    expect(summary.reposTracked).toBe(2);
    expect(summary.reposActive).toBe(1);
    expect(summary.commits).toBe(1);
  });
});
