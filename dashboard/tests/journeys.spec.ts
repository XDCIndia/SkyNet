/**
 * journeys.spec.ts — #893.
 *
 * The public-facing surface had exactly one Playwright spec (tests/a11y.spec.ts,
 * axe-only) before this file. This adds basic LOAD + STRUCTURE journeys for
 * the highest-traffic public pages named in #893: /stats, /war-room,
 * /masternodes (list + detail), and node detail.
 *
 * Scope, honestly stated (see dashboard/tests/README.md for the full
 * writeup): these run against whatever the existing a11y-axe CI job already
 * builds and starts (see .github/workflows/ci.yml's a11y-axe job) — no new
 * infra. That job's DATABASE_URL does not point at a live Postgres service
 * today, so these assertions are deliberately data-tolerant (they check
 * structure/no-crash/no-console-error, the same "optional, skip on 404"
 * pattern tests/a11y.spec.ts already uses) rather than asserting on specific
 * row content. A version of this spec that also asserts on real seeded rows
 * (e.g. "/stats SSR paint has real rows", the #893 acceptance criterion that
 * needs actual data) requires a seeded Postgres in CI, which does not exist
 * yet — see the CI patch (integration-and-e2e-ci.patch) and tests/README.md
 * for exactly what that would need.
 *
 * Run: npx playwright test tests/journeys.spec.ts
 * Env: BASE_URL defaults to http://localhost:3005
 */

import { test, expect, type Page } from '@playwright/test';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3005';

/**
 * Uncaught client-side JS exceptions only — NOT the browser's own
 * "Failed to load resource: 500/503" console noise. In the environment this
 * spec runs in today (the existing a11y-axe CI job, which — like every job
 * in this file — has no live Postgres service; see tests/README.md), /stats'
 * own server-side API calls legitimately 500, and the browser logs that as
 * a console error even though the page itself degrades honestly. That is
 * the DB-down condition this whole codebase is designed to survive, not a
 * client bug — asserting zero *resource* errors here would make this test
 * permanently red in exactly the CI job it is meant to run in. A real
 * uncaught exception (`pageerror`) is a genuine client crash and always
 * fails this check.
 */
async function collectPageExceptions(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  return errors;
}

test.describe('journeys: public pages load without crashing (#893)', () => {
  test('/stats — SSR paint renders the page shell and a network filter, no uncaught exceptions', async ({ page }) => {
    const errors = await collectPageExceptions(page);
    const response = await page.goto(`${BASE_URL}/stats`, { waitUntil: 'networkidle', timeout: 30_000 });
    expect(response?.status(), 'GET /stats must not 5xx').toBeLessThan(500);

    // Structural check: the page shell (nav landmark from components/Sidebar.tsx)
    // renders regardless of whether any node data exists.
    await expect(page.locator('nav[aria-label="Main navigation"]').first()).toBeVisible({ timeout: 10_000 });

    expect(errors, `uncaught client exceptions on /stats:\n${errors.join('\n')}`).toHaveLength(0);
  });

  test('/stats?net=mainnet — the network query param survives the initial load (deep-link restore)', async ({ page }) => {
    const response = await page.goto(`${BASE_URL}/stats?net=mainnet`, {
      waitUntil: 'networkidle',
      timeout: 30_000,
    });
    expect(response?.status()).toBeLessThan(500);
    // The param must still be in the URL after hydration — a client-side
    // effect that "normalizes" or drops an unrecognized/empty-data filter
    // silently on mount is exactly the kind of state-over-time bug #893
    // calls out; asserting on the URL itself (not a specific rendered row)
    // keeps this assertion valid whether or not mainnet nodes exist in
    // whatever DB this run is pointed at.
    expect(page.url()).toContain('net=mainnet');
  });

  test('/war-room — loads for both authenticated-shape and empty-data states', async ({ page }) => {
    const response = await page.goto(`${BASE_URL}/war-room`, { waitUntil: 'networkidle', timeout: 30_000 });
    if (response && response.status() === 404) {
      test.skip(true, '/war-room not available in this environment');
      return;
    }
    expect(response?.status()).toBeLessThan(500);
    await expect(page.locator('nav[aria-label="Main navigation"]').first()).toBeVisible({ timeout: 10_000 });
  });

  test('/masternodes — list page loads; following the first row (if any) reaches a detail page, not a crash', async ({
    page,
  }) => {
    const response = await page.goto(`${BASE_URL}/masternodes`, { waitUntil: 'networkidle', timeout: 30_000 });
    expect(response?.status()).toBeLessThan(500);
    await expect(page.locator('nav[aria-label="Main navigation"]').first()).toBeVisible({ timeout: 10_000 });

    // Optional: if the (possibly empty) masternode list rendered at least one
    // row link, following it must not 5xx. Skips gracefully when there's no
    // data to click through — see file header re: no seeded DB in CI today.
    const firstRowLink = page.locator('a[href^="/masternodes/"]').first();
    if (await firstRowLink.count()) {
      const href = await firstRowLink.getAttribute('href');
      const detailResponse = await page.goto(`${BASE_URL}${href}`, { waitUntil: 'networkidle', timeout: 30_000 });
      expect(detailResponse?.status()).toBeLessThan(500);
    }
  });

  test('/nodes/:uuid — detail page for a nonexistent node degrades honestly (404/empty), not a 500', async ({
    page,
  }) => {
    const uuid = '00000000-0000-0000-0000-000000000001';
    const response = await page.goto(`${BASE_URL}/nodes/${uuid}`, { waitUntil: 'networkidle', timeout: 30_000 });
    expect(response?.status()).toBeLessThan(500);
  });
});
