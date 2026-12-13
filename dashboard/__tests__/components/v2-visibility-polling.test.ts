import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// Regression guard for #387: every v2 data-fetching page must use the shared
// visibility-aware polling helper instead of a raw setInterval loop.

const PAGES = [
  'app/v2/nodes/page.tsx',
  'app/v2/nodes/[id]/page.tsx',
  'app/v2/peers/page.tsx',
  'app/v2/fleet/page.tsx',
  'app/v2/network/page.tsx',
  'app/v2/issues/page.tsx',
  'app/v2/alerts/page.tsx',
  'app/v2/analytics/page.tsx',
  'app/v2/masternodes/page.tsx',
  'app/v2/multi-client/page.tsx',
];

function readPage(relativePath: string): string {
  return readFileSync(join(__dirname, '../..', relativePath), 'utf8');
}

describe('v2 pages — visibility-aware polling (#387)', () => {
  it('app/v2/page.tsx is a workspace-shell re-export and its home component uses visibility-aware polling', () => {
    const source = readPage('app/v2/page.tsx');
    expect(source).toContain("export { default } from '@/components/home/ClassicHomePage'");
    expect(source).not.toMatch(/setInterval\(/);

    const home = readPage('components/home/ClassicHomePage.tsx');
    expect(home).toMatch(/from\s+['"]@\/lib\/hooks\/useVisibilityPolling['"]/);
    expect(home).toMatch(/useVisibilityPolling|startVisibilityPolling/);
    expect(home).not.toMatch(/setInterval\([^)]*,?\s*15000\s*\)/);
  });

  it.each(PAGES)('%s imports the visibility polling helper', (relativePath) => {
    const source = readPage(relativePath);
    expect(source).toMatch(/from\s+['"]@\/lib\/hooks\/useVisibilityPolling['"]/);
    expect(source).toMatch(/useVisibilityPolling|startVisibilityPolling/);
  });

  it.each(PAGES)('%s no longer uses a raw 15s setInterval loop', (relativePath) => {
    const source = readPage(relativePath);
    expect(source).not.toMatch(/setInterval\([^)]*,?\s*15000\s*\)/);
  });
});
