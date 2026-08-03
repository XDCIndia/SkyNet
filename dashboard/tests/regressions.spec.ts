/**
 * regressions.spec.ts — #893's "regression pack encoding the fixed July bugs
 * so they cannot return."
 *
 * Each test below pins one specific, previously-shipped UX bug named in
 * #893. Two of the four bugs originally needed multiple *rows of real node
 * data* to assert anything meaningful about, and were left as `test.fixme`
 * because the CI job these specs originally ran against had no seeded
 * database (see tests/README.md's history). That infrastructure gap is
 * closed as of #999 Phase 0 (`npm run e2e` provisions and migrates a real
 * disposable database per run) — so both are now seeded for real via
 * tests/e2e-support/fixtures-db.ts and un-skipped below:
 *
 *   - "stats pagination survives a WS telemetry tick" (#872) — seeded with
 *     26 nodes (one more than the 25-row page size) on a dedicated fixture
 *     chain, and the WS tick itself is simulated with a scripted fake
 *     `WebSocket` (see the test) rather than a second server process: this
 *     harness deliberately runs no `ws-server.ts` (tests/README.md's "no new
 *     e2e infra" decision — the real one is a standalone process on its own
 *     port, not something `next start` boots), so there is no live socket
 *     for a real 10s broadcast to arrive on. Injecting a scripted message
 *     through the SAME client code path (`useWebSocket`'s `onmessage`) tests
 *     the exact regression (`page` state surviving a `nodes` payload
 *     refresh) without adding a second server.
 *   - "the Network column shows the correct value per row, not one value
 *     repeated" (#879-family) — the literal UI element this named (a
 *     per-row Network column in the all-chains node table) no longer exists:
 *     #925 step 3 removed the network selector/column, and #925 step
 *     5/#972 replaced per-chain identity display with a fleet-wide client×
 *     chain matrix (`selected === 'all'`) plus a per-chain drill-in strip
 *     (`ChainClientStrip`, `selected !== 'all'`). The modern instance of the
 *     SAME defect class ("one chain's data silently repeated/bleeding into
 *     another's display") is whether that drill-in strip is genuinely
 *     chain-scoped — so this is now a real test of THAT, not the column that
 *     no longer exists.
 *
 * Run: npx playwright test tests/regressions.spec.ts
 * Env: BASE_URL defaults to http://localhost:3005
 */

import { test, expect } from '@playwright/test';
import { upsertFixtureNode } from './e2e-support/fixtures-db';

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
  // Previously `test.fixme` — un-skipped now that the disposable-database
  // infrastructure (#999 Phase 0) exists to seed real, multi-row node data
  // into. See the file header for what changed and why each is written the
  // way it is below.
  // ─────────────────────────────────────────────────────────────────────────

  test('/stats — pagination survives a WS telemetry tick (#872)', async ({ page }) => {
    // #872's bug: the page-reset effect keyed on `nodes` itself, which is a
    // brand-new array reference on every ~10s WS broadcast even when the
    // same rows are redelivered — so page 2+ was unreachable in practice.
    // The fix keys the reset on `listId` (the selected chain) instead.
    //
    // 26 nodes (DEFAULT_PAGE_SIZE in components/stats/StatsNodeTable.tsx is
    // 25) on one dedicated fixture chain so a single-chain drill-in
    // (`exceptionsFirst` is false there — the full census always paginates,
    // unlike the 'all' view's exceptions-first default) has a real page 2.
    const CHAIN_ID = 900401;
    const NODE_COUNT = 26;
    const nodes: Array<{ name: string; blockNumber: number }> = [];
    for (let i = 0; i < NODE_COUNT; i++) {
      const name = `e2e-page-${String(i).padStart(2, '0')}`;
      const blockNumber = 5_000_000 - i; // strictly descending -> deterministic sort order
      nodes.push({ name, blockNumber });
      await upsertFixtureNode({ name, chainId: CHAIN_ID, blockHeight: blockNumber, clientType: 'geth' });
    }
    const lowestNode = nodes[NODE_COUNT - 1]!; // the only row that lands on page 2

    // Install a scripted fake WebSocket BEFORE navigation (an init script
    // runs before any page script, including the component that constructs
    // `new WebSocket(...)` on mount) — see the file header for why this
    // stands in for a live ws-server.ts tick rather than starting one.
    await page.addInitScript(() => {
      class E2EFakeSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        url: string;
        readyState = 0;
        onopen: ((ev: unknown) => void) | null = null;
        onmessage: ((ev: { data: string }) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        onclose: ((ev: unknown) => void) | null = null;
        constructor(url: string) {
          this.url = url;
          (window as any).__e2eSocket = this;
          setTimeout(() => {
            this.readyState = E2EFakeSocket.OPEN;
            this.onopen?.({});
          }, 10);
        }
        send(_data: string) {
          /* subscribe messages are swallowed — this test drives `onmessage` directly */
        }
        close() {
          this.readyState = E2EFakeSocket.CLOSED;
          this.onclose?.({});
        }
      }
      (window as any).WebSocket = E2EFakeSocket;
    });

    await page.goto(`${BASE_URL}/stats?net=${CHAIN_ID}`, { waitUntil: 'networkidle', timeout: 30_000 });

    const nextPageButton = page.getByLabel('Next page');
    await expect(nextPageButton).toBeVisible({ timeout: 15_000 });
    await nextPageButton.click();
    await expect(page.getByText(/^Page 2 \//)).toBeVisible();
    await expect(page.getByText(lowestNode.name)).toBeVisible();

    // Simulate one WS telemetry tick: the SAME 26 nodes, same chain, one
    // field bumped (peers) so this is a genuinely new payload, not a no-op —
    // exactly what a routine ~10s broadcast looks like from the client's
    // point of view.
    const wsNodesPayload = {
      network: [],
      nodes: nodes.map((n) => ({
        name: n.name,
        chainId: CHAIN_ID,
        network: 'e2e-fixture-900401',
        ip: null,
        coinbase: null,
        clientType: 'geth',
        clientVersion: null,
        blockNumber: n.blockNumber,
        blockHash: null,
        peers: 5,
        pending: null,
        gasPrice: null,
        latencyMs: null,
        active: true,
        syncing: false,
        mining: null,
        uptimePercent: null,
        propagationMs: null,
        lastCommitted: null,
        lat: null,
        lng: null,
        country: null,
      })),
    };
    await page.evaluate((payload) => {
      const sock = (window as any).__e2eSocket;
      if (!sock) throw new Error('e2e fake WebSocket was never installed');
      sock.onmessage?.({
        data: JSON.stringify({ type: 'nodes', data: payload, timestamp: new Date().toISOString() }),
      });
    }, wsNodesPayload);

    // The regression: before #872, this WS push would have reset `page`
    // back to 1. It must not.
    await expect(page.getByText(/^Page 2 \//)).toBeVisible();
    await expect(page.getByText(lowestNode.name)).toBeVisible();
  });

  test('/stats drill-in — per-chain client diversity strip shows only THIS chain\'s clients, never another chain\'s bleeding in (#972)', async ({
    page,
  }) => {
    // #925 step 5 replaced the old per-chain ClientDiversity panel with a
    // fleet-wide client×chain matrix gated to `selected === 'all'`, which
    // left single-chain drill-ins (`?net=X`) with NO client information at
    // all — #972 added ChainClientStrip back for that case. This is the
    // modern instance of "one chain's data silently repeats/bleeds into
    // another's display" the original (now-removed) Network column fixme
    // named: seed a client type unique to a SECOND chain and assert it never
    // renders as "present" on the first chain's strip.
    const CHAIN_A = 900301; // 2 geth nodes
    const CHAIN_B = 900302; // 1 besu node — must never show as present on chain A's strip
    await upsertFixtureNode({ name: 'e2e-diversity-a1', chainId: CHAIN_A, clientType: 'geth', blockHeight: 100 });
    await upsertFixtureNode({ name: 'e2e-diversity-a2', chainId: CHAIN_A, clientType: 'geth', blockHeight: 101 });
    await upsertFixtureNode({ name: 'e2e-diversity-b1', chainId: CHAIN_B, clientType: 'besu', blockHeight: 200 });

    await page.goto(`${BASE_URL}/stats?net=${CHAIN_A}`, { waitUntil: 'networkidle', timeout: 30_000 });

    const strip = page.locator('section[aria-label="Client diversity on this chain"]');
    await expect(strip).toBeVisible({ timeout: 15_000 });

    // Present: Geth, this chain's own client, with a real count.
    const gethChip = strip.locator('li').filter({ hasText: 'Geth' });
    await expect(gethChip).toBeVisible();
    await expect(gethChip.locator('details')).toHaveCount(0); // "present" chips never render the absence <details>
    await expect(gethChip).toContainText('2');

    // Absent here: Besu exists (on chain B) but must never render as
    // "present" under chain A's strip — the exact bleed-through #972 fixed.
    const besuChip = strip.locator('li').filter({ hasText: 'Besu' });
    await expect(besuChip).toBeVisible();
    await expect(besuChip.locator('details')).toHaveCount(1); // absent chips render a collapsible reason
  });
});
