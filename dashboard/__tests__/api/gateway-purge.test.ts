/**
 * Regression test for issue #407 — API Gateway silently swallowed malformed
 * JSON request bodies.
 *
 * The vulnerable `dashboard/app/api/gateway/[[...path]]/route.ts` handler was
 * purged in the gateway cleanup (#658-#660, #663). This test ensures the
 * vulnerable route file is not reintroduced and that no replacement gateway
 * route under app/api/gateway swallows JSON.parse failures.
 */

import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DASHBOARD_ROOT = path.resolve(__dirname, '../..');
const GATEWAY_DIR = path.join(DASHBOARD_ROOT, 'app', 'api', 'gateway');
const VULNERABLE_ROUTE = path.join(GATEWAY_DIR, '[[...path]]', 'route.ts');

function collectGatewayRoutes(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectGatewayRoutes(full));
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('gateway route purge (#407)', () => {
  it('does not contain the original vulnerable catch-all gateway route', () => {
    expect(fs.existsSync(VULNERABLE_ROUTE)).toBe(false);
  });

  it('has no gateway routes under app/api/gateway', () => {
    const routes = collectGatewayRoutes(GATEWAY_DIR);
    expect(routes).toEqual([]);
  });

});
