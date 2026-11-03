import { describe, it, expect } from 'vitest';
import { activeNavigationPath, matchWorkspacePage, searchWorkspacePages, workspaceHref, workspacePages } from '@/lib/workspace-navigation';

describe('workspace navigation', () => {
  it('retains the chain only for a verified net-aware target', () => {
    expect(workspaceHref('/stats', '?net=2040&secret=ignored')).toBe('/stats?net=2040');
    expect(workspaceHref('/network/upgrades', '?net=51')).toBe('/network/upgrades?net=51');
    expect(workspaceHref('/fleet', '?net=2040')).toBe('/fleet');
    expect(workspaceHref('/pages', '?net=2040')).toBe('/pages?net=2040');
    for (const net of ['-1', '0', 'all', '2e3', 'abc', '9007199254740992']) {
      expect(workspaceHref('/stats', `?net=${net}`)).toBe('/stats');
    }
  });
  it('does not create fake entity IDs or incomplete block links', () => {
    expect(workspaceHref('/nodes/[id]', '')).toBe('/nodes');
    expect(workspaceHref('/masternodes/[address]', '')).toBe('/masternodes');
    expect(workspaceHref('/stats/block', '?net=2040')).toBe('/stats?net=2040');
    expect(workspaceHref('/share/[token]', '')).toBe('/');
    expect(workspaceHref('/validator/[address]/scorecard', '')).toBe('/masternodes/scorecard');
  });
  it('matches the longest complete navigation path', () => {
    expect(activeNavigationPath('/alerts/broadcasts', ['/alerts', '/alerts/broadcasts'])).toBe('/alerts/broadcasts');
    expect(activeNavigationPath('/node-scanner', ['/nodes', '/'])).toBeUndefined();
    expect(activeNavigationPath('/nodes/abc', ['/nodes', '/'])).toBe('/nodes');
  });
  it('matches dynamic routes without treating a sibling as a child', () => {
    expect(matchWorkspacePage('/nodes/abc')?.path).toBe('/nodes/[id]');
    expect(matchWorkspacePage('/nodes/benchmark')?.path).toBe('/nodes/benchmark');
    expect(matchWorkspacePage('/nodes/abc/extra')).toBeUndefined();
  });
  it('keeps the complete route inventory searchable without duplicate paths', () => {
    expect(workspacePages).toHaveLength(73);
    expect(new Set(workspacePages.map(page => page.path)).size).toBe(73);
    expect(searchWorkspacePages('reward').some(page => page.path === '/masternodes/calculator')).toBe(true);
    expect(searchWorkspacePages('not-a-page-xyz')).toHaveLength(0);
  });
});
