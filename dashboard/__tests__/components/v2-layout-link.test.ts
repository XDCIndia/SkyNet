import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

// Regression guard for #382: the v2 layout must use Next.js <Link> for
// client-side navigation — native <a> elements cause full page reloads.

const source = readFileSync(join(__dirname, '../../app/v2/layout.tsx'), 'utf8');

describe('app/v2/layout.tsx — navigation links (#382)', () => {
  it('imports Link from next/link', () => {
    expect(source).toMatch(/import\s+Link\s+from\s+'next\/link'/);
  });

  it('renders nav items with Next.js <Link>', () => {
    // NavItem should wrap its content in <Link>, not <a>.
    expect(source).toMatch(/<Link\s+href=\{href\}/);
    expect(source).not.toMatch(/<a\s+href=\{href\}/);
    expect(source).not.toMatch(/<a\s+href=/);
  });

  it('keeps internal v2 routes as Link entries', () => {
    const internalRoutes = ['/v2', '/v2/nodes', '/v2/fleet', '/v2/alerts', '/v2/issues', '/v2/analytics', '/v2/network', '/v2/peers', '/v2/masternodes', '/v2/explorer', '/v2/register'];
    for (const route of internalRoutes) {
      expect(source).toMatch(new RegExp(`href[:=]\\s*['"]${route}['"]`));
    }
  });
});
