/**
 * regressions.spec.ts — #893's "regression pack encoding the fixed July bugs
 * so they cannot return."
 *
 * Each test below pins one specific, previously-shipped UX bug named in
 * #893. Two of the four bugs listed in the issue (stats pagination surviving
 * a WS tick, and the Network column printing one value on every row) need
 * multiple *rows of real node data* to assert anything meaningful about —
 * there is no seeded database in the CI environment this spec runs in today
 * (see tests/README.md). Rather than write an assertion that would pass
 * vacuously against an empty table (which is worse than no test — it looks
 * like coverage), those two are left as `test.fixme` with a comment stating
 * exactly what they need. The other two (alerts "All clear" before first
 * fetch, and the theme control's dark→light→system→dark cycle) are fully
 * self-contained — one via request interception, one via pure UI
 * interaction — and run for real below.
 *
 * Run: npx playwright test tests/regressions.spec.ts
 * Env: BASE_URL defaults to http://localhost:3005
 */

import { test, expect } from '@playwright/test';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3005';

test.describe('regression pack — July UX bugs (#893)', () => {
  test('/alerts — never shows "All clear" before the first fetch resolves (#83)', async ({ page }) => {
    // Delay the active-alerts response so the pre-resolution window is long
    // enough to assert against. Before #83's fix, `activeAlerts` defaulted to
    // `[]` and rendered "All clear — no active alerts" immediately, which is
    // a claim about live operator-facing state that had not been fetched
    // yet. The fix gates that copy behind `!loading` and shows a skeleton
    // instead — this test pins exactly that ordering.
    await page.route('**/api/v1/alerts/active**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        // /api/v1/alerts/active responds { success, data: Alert[] } — the
        // page does `setActiveAlerts(data.data)` (app/alerts/page.tsx),
        // so `data` itself must be the (empty) array, not a wrapper object.
        body: JSON.stringify({ success: true, data: [] }),
      });
    });

    await page.goto(`${BASE_URL}/alerts`, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    // Immediately after navigation — while the intercepted request is still
    // in flight — "All clear" must not be on the page.
    await expect(page.getByText('All clear — no active alerts')).not.toBeVisible();

    // Once the delayed response resolves, the honest empty state IS allowed
    // to appear (there really are zero alerts, per the mocked response).
    await expect(page.getByText('All clear — no active alerts')).toBeVisible({ timeout: 5_000 });
  });

  test('theme control — dark → light → system → dark is reachable and never gets visibly stuck (#868/#871)', async ({
    page,
  }) => {
    await page.goto(BASE_URL, { waitUntil: 'networkidle', timeout: 30_000 });

    // components/Sidebar.tsx's desktop ThemeToggle renders its own
    // formatThemeLabel() output as the button's visible text (no
    // aria-label — a SEPARATE mobile-top-bar quick toggle uses an
    // aria-label starting with "Current theme", but that one is hidden at
    // this (desktop) viewport). Scope to the visible <aside> so this can't
    // accidentally match the same component's second copy rendered
    // (hidden) inside the mobile nav drawer.
    const themeButton = page
      .locator('aside:visible')
      .locator('button', { hasText: /^(Dark|Light|System)/ })
      .first();
    await expect(themeButton).toBeVisible({ timeout: 10_000 });

    const labelsSeen: string[] = [];
    for (let i = 0; i < 4; i++) {
      const label = (await themeButton.textContent())?.trim() ?? '';
      labelsSeen.push(label);
      await themeButton.click();
      // Let next-themes' class/attribute update settle before reading the
      // next label.
      await page.waitForTimeout(150);
    }

    // #868: the decision must key off the stored `theme`, not
    // `resolvedTheme` — the observable symptom was that clicking from a
    // state that currently rendered dark could get stuck. Four clicks from
    // any starting point must visit at least 2 distinct labels (proves the
    // control is not a no-op) and must cycle back to its starting label by
    // the 4th read (3 clicks = one full dark/light/system loop).
    const distinctLabels = new Set(labelsSeen);
    expect(distinctLabels.size).toBeGreaterThan(1);
    expect(labelsSeen[3]).toBe(labelsSeen[0]);

    // #871: 'system' must never render as an unlabelled "System" that looks
    // identical to whichever appearance it happens to resolve to right now.
    for (const label of labelsSeen) {
      if (label.includes('System')) {
        expect(label).toMatch(/System \((Light|Dark)\)/);
      }
    }
  });

  test('/register — the sidebar stays visible on the post-registration API-key screen (#867)', async ({ page }) => {
    // Mocks the registration POST so this runs with no backend/DB dependency
    // — the bug being pinned is a LAYOUT regression (the success view lost
    // <DashboardLayout>), not a backend behavior, so a real DB adds nothing
    // here but a point of failure.
    await page.route('**/api/v1/nodes/register', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            nodeId: '00000000-0000-0000-0000-0000000000ff',
            name: 'itest-e2e-node',
            host: '203.0.113.9',
            role: 'fullnode',
            createdAt: new Date().toISOString(),
            apiKey: 'itest-fake-api-key-do-not-use',
          },
          setupCommand: 'curl -sSL https://example.invalid/install.sh | bash',
        }),
      });
    });

    await page.goto(`${BASE_URL}/register`, { waitUntil: 'networkidle', timeout: 30_000 });

    await page.locator('#reg-name').fill('itest-e2e-node');
    await page.locator('#reg-host').fill('203.0.113.9');
    // Role buttons are labelled `${label}: ${description}` (app/register/page.tsx) —
    // "Full Node" is one of the four fixed ROLES entries.
    await page.locator('button[aria-label^="Full Node:"]').click();
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.locator('#reg-email').fill('itest@example.invalid');
    await page.getByRole('button', { name: 'Continue to Review' }).click();

    await page.getByRole('button', { name: /Complete Registration/ }).click();

    await expect(page.getByText('Registration Complete!')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('itest-fake-api-key-do-not-use')).toBeVisible();

    // The regression: the success view previously rendered OUTSIDE
    // <DashboardLayout>, dropping the sidebar exactly when the one-time API
    // key (never shown again) is on screen.
    await expect(page.locator('nav[aria-label="Main navigation"]').first()).toBeVisible();
  });

  // ─────────────────────────────────────────────────────────────────────────
  // NOT covered — need seeded, multi-row node data this environment does not
  // have (see tests/README.md). Left as fixme (skipped, but visible in
  // Playwright's report as "needs attention") rather than deleted, so the
  // gap stays tracked instead of silently disappearing.
  // ─────────────────────────────────────────────────────────────────────────

  test.fixme(
    '/stats — pagination survives a WS telemetry tick (#872) — needs >1 page of seeded nodes + a live WS tick',
    async () => {
      // Needs: a seeded DB with enough nodes to paginate, plus either a real
      // ws-server.ts broadcasting a tick during the test or a route-level
      // way to trigger one. Assertion once available: advance to page 2,
      // let one WS tick land, assert the page is still 2 (not reset to 1).
    }
  );

  test.fixme(
    '/stats — the Network column shows the correct value per row, not one value repeated (#879-family)',
    async () => {
      // Needs: seeded nodes spanning >1 network (mainnet + apothem) so the
      // column has more than one distinct value to tell apart in the first
      // place — meaningless against an empty or single-network table.
    }
  );
});
