import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { filterWorkspacePages, V2_WORKSPACE_PATHS } from '@/lib/workspace-pages';

// #382 still applies after v2 moves into the shared workspace: internal
// navigation uses Next.js Link, and every alternate view remains reachable.
const sidebar = readFileSync(join(__dirname, '../../components/Sidebar.tsx'), 'utf8');
const directory = readFileSync(join(__dirname, '../../components/WorkspaceHeader.tsx'), 'utf8');

describe('shared workspace — v2 navigation (#382)', () => {
  it('uses Next.js Link for sidebar and directory routes', () => {
    for (const source of [sidebar, directory]) {
      expect(source).toContain("import Link from 'next/link'");
      expect(source).toContain('<Link');
      expect(source).not.toMatch(/<a\s+href=/);
    }
  });

  it('exposes all real v2 routes through the shared directory', () => {
    const paths = filterWorkspacePages('').map(page => page.path);
    for (const path of V2_WORKSPACE_PATHS) expect(paths).toContain(path);
    expect(paths).not.toContain('/v2/explorer');
  });
});
