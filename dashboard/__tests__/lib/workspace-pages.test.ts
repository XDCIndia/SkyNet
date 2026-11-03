import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalWorkspacePath, filterWorkspacePages, getWorkspacePage, matchesWorkspacePath, WORKSPACE_PAGES, V2_WORKSPACE_PATHS } from '@/lib/workspace-pages';

describe('workspace navigation', () => {
  it('matches whole segments and gives detail pages a useful context', () => {
    expect(matchesWorkspacePath('/nodes-old', '/nodes')).toBe(false);
    expect(matchesWorkspacePath('/nodes/example', '/nodes')).toBe(true);
    expect(getWorkspacePage('/nodes/example').title).toBe('Node details');
    expect(getWorkspacePage('/nodes/benchmark').title).toBe('Node benchmark');
    expect(getWorkspacePage('/masternodes/scorecard').title).toBe('Validator health');
    expect(getWorkspacePage('/network/upgrades').title).toBe('Network upgrades');
    expect(getWorkspacePage('/validator/0x123/scorecard').title).toBe('Validator scorecard');
    expect(getWorkspacePage('/share/example-token').title).toBe('Shared report');
  });

  it('resolves alternate views without using a stale pathname', () => {
    expect(canonicalWorkspacePath('/v2/multi-client')).toBe('/dashboard/multi-client');
    expect(getWorkspacePage('/v2/nodes/example').title).toBe('Node details');
    expect(getWorkspacePage('/v2/alerts').title).toBe('Alerts');
    expect(getWorkspacePage('/v2/issues').title).toBe('Issues');
  });

  it('finds tasks with multiple words and handles empty results', () => {
    expect(filterWorkspacePages('  VALIDATOR health ').some(page => page.path === '/masternodes/scorecard')).toBe(true);
    expect(filterWorkspacePages('nonexistent task xyz')).toEqual([]);
    expect(filterWorkspacePages('').length).toBe(WORKSPACE_PAGES.length + V2_WORKSPACE_PATHS.length);
  });

  it('links only to real static page routes, including the alternative views', () => {
    const pages = filterWorkspacePages('');
    expect(new Set(pages.map(page => page.path)).size).toBe(pages.length);
    for (const page of pages) {
      expect(fs.existsSync(path.join(process.cwd(), 'app', page.path, 'page.tsx')), page.path).toBe(true);
    }
    expect(pages.some(page => page.path === '/v2/explorer')).toBe(false);
  });

  it('provides context for every current page route', () => {
    function routes(dir: string): string[] {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
        ? routes(path.join(dir, entry.name))
        : entry.name === 'page.tsx' ? [path.join(dir, entry.name)] : []);
    }
    for (const file of routes(path.join(process.cwd(), 'app'))) {
      const route = '/' + path.relative(path.join(process.cwd(), 'app'), path.dirname(file)).replaceAll(path.sep, '/').replace(/\[[^\]]+\]/g, 'example');
      const page = getWorkspacePage(route);
      expect(page.description.length, route).toBeGreaterThan(20);
      if (route !== '/' && route !== '/v2' && !route.startsWith('/share/')) expect(page.title, route).not.toBe('Overview');
    }
  });
});
