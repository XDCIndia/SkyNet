/**
 * a11y.spec.ts — Sprint 7 Day 2, advances #149
 * Updated Sprint 14 (#149 promotion): added /register, /masternodes, /peers,
 * /issues routes; a11y-axe CI job promoted from advisory to REQUIRED.
 *
 * Runs @axe-core/playwright against key routes. Fails on serious/critical
 * violations; prints warnings for moderate violations but does NOT fail.
 *
 * Routes:
 *   /            — dashboard home
 *   /alerts      — alerts list
 *   /fleet       — fleet management
 *   /nodes/[id]  — node detail (uses a placeholder UUID; skips gracefully on 404)
 *   /register    — node registration
 *   /masternodes — masternode list
 *   /peers       — peer management
 *   /issues      — issues tracker
 *
 * Run: npx playwright test tests/a11y.spec.ts
 * Env: BASE_URL defaults to http://localhost:3005
 */

import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3005';

// A stable-ish node UUID to test the detail page; if it 404s we skip gracefully
const SAMPLE_NODE_UUID = process.env.SAMPLE_NODE_UUID || '00000000-0000-0000-0000-000000000001';

const ROUTES = [
  { path: '/', name: 'home' },
  { path: '/alerts', name: 'alerts' },
  { path: '/fleet', name: 'fleet' },
  { path: `/nodes/${SAMPLE_NODE_UUID}`, name: 'node-detail', optional: true },
  // Added in Sprint 14 (#149 — tighter axe coverage)
  { path: '/register', name: 'register', optional: true },
  { path: '/masternodes', name: 'masternodes', optional: true },
  { path: '/peers', name: 'peers', optional: true },
  { path: '/issues', name: 'issues', optional: true },
];

for (const route of ROUTES) {
  test(`a11y: ${route.name} (${route.path})`, async ({ page }) => {
    const response = await page.goto(`${BASE_URL}${route.path}`, {
      waitUntil: 'networkidle',
      timeout: 30_000,
    });

    // Skip optional routes that don't exist or redirect (e.g. node detail with
    // fake UUID, or routes that require auth/DB data not available in CI)
    if (route.optional && response && (response.status() === 404 || response.status() === 302)) {
      console.warn(`[a11y] Skipping ${route.path} — ${response.status()} (not available in CI)`);
      test.skip();
      return;
    }

    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();

    // Warn-only for moderate
    const moderate = results.violations.filter(v => v.impact === 'moderate');
    if (moderate.length > 0) {
      console.warn(`[a11y] ${route.path} — ${moderate.length} moderate violation(s) (advisory):`);
      moderate.forEach(v => {
        console.warn(`  [moderate] ${v.id}: ${v.description} (${v.nodes.length} node(s))`);
      });
    }

    // Fail on serious + critical
    const blocking = results.violations.filter(
      v => v.impact === 'serious' || v.impact === 'critical'
    );

    if (blocking.length > 0) {
      const summary = blocking
        .map(v => `  [${v.impact}] ${v.id}: ${v.description}\n` +
          v.nodes.slice(0, 3).map(n => `    - ${n.html.slice(0, 120)}`).join('\n'))
        .join('\n');

      // Use expect to emit a clear failure message
      expect(blocking, `Serious/critical a11y violations on ${route.path}:\n${summary}`).toHaveLength(0);
    }
  });
}
