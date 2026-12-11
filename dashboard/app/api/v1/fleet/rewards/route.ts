import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  buildFleetRewardsCsv,
  buildRewardsPdf,
  computeRewardTotals,
  getXdcPriceQuote,
  iterateEpochRewards,
  listRewardShortfalls,
  normalizeAddress,
  summarizeEpochRewards,
  EpochReward,
} from '@/lib/reward-ledger';
import {
  aggregateDaily,
  annotateRewardRows,
  buildDailyRewardsCsv,
  dateRangeToEpochs,
  parseDateParam,
  resolveTimezone,
  StatementUnavailableError,
} from '@/lib/reward-statement';
import { listEntityLabels } from '@/lib/entity-labels';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;
const MAX_FLEET_ADDRESSES = 50;

/**
 * GET /api/v1/fleet/rewards
 * Fleet-level consolidated reward statement (Epic #477).
 *
 * Aggregates the persisted reward ledger (migration 117/151) across an
 * operator's whole fleet: per-node subtotals plus a grand total, with the
 * same CSV/PDF export formats and fiat provenance as the single-node
 * endpoint. Served from the persisted ledger only — a fleet-wide live
 * chain sync would fan out to N×epochs RPC calls per request, so callers
 * refresh individual nodes via /api/v1/masternodes/[address]/rewards.
 *
 * Address selection (exactly one required):
 *   addresses=0x…,0x…  — explicit comma-separated list (max 50)
 *   entity=Acme Ops    — every address in the curated entity-labels
 *                        registry (issue #726) whose `entity` matches
 *                        (case-insensitive)
 *
 * Query params:
 *   format=json (default) | csv | pdf
 *   from, to  — inclusive calendar dates (YYYY-MM-DD) in `tz` (IANA name,
 *               default UTC; 400 when invalid) scoping every node's rows (#1163)
 *   aggregate=daily — per-address, per-day totals (JSON `daily`, CSV daily rows)
 *   Rows carry rewardDay + that day's priceUsd (spot fallback is marked).
 */
export async function GET(request: NextRequest) {
  try {
    // Authenticate request (dashboard reads allowed, matching other v1 GETs)
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const format = searchParams.get('format') ?? 'json';
    if (!['json', 'csv', 'pdf'].includes(format)) {
      return NextResponse.json(
        { success: false, error: 'Invalid format (expected json, csv or pdf)' },
        { status: 400 },
      );
    }

    // Calendar-date range + timezone (#1163).
    const tz = resolveTimezone(searchParams.get('tz'));
    if (tz == null) {
      return NextResponse.json(
        { success: false, error: 'Invalid tz (expected an IANA timezone name, e.g. Asia/Kolkata)' },
        { status: 400 },
      );
    }
    const fromRaw = searchParams.get('from');
    const toRaw = searchParams.get('to');
    const from = fromRaw == null ? null : parseDateParam(fromRaw);
    const to = toRaw == null ? null : parseDateParam(toRaw);
    if ((fromRaw != null && !from) || (toRaw != null && !to) || (from && to && from > to)) {
      return NextResponse.json(
        { success: false, error: 'Invalid from/to (expected YYYY-MM-DD, from <= to)' },
        { status: 400 },
      );
    }
    const aggregate = searchParams.get('aggregate');
    if (aggregate != null && aggregate !== 'daily') {
      return NextResponse.json(
        { success: false, error: 'Invalid aggregate (expected daily)' },
        { status: 400 },
      );
    }
    const dateQuery =
      (from ? `&from=${from}` : '') + (to ? `&to=${to}` : '') + (from || to ? `&tz=${encodeURIComponent(tz)}` : '');
    let range: { sinceEpoch?: number; untilEpoch?: number } = {};
    if (from || to) {
      try {
        const mapped = await dateRangeToEpochs({ from, to, tz });
        range = { sinceEpoch: mapped.sinceEpoch, untilEpoch: mapped.untilEpoch };
      } catch (error) {
        if (error instanceof StatementUnavailableError) {
          return NextResponse.json({ success: false, error: error.message }, { status: 503 });
        }
        throw error;
      }
    }

    // ── Resolve the fleet address set ──────────────────────────────────
    const addressesParam = searchParams.get('addresses');
    const entityParam = searchParams.get('entity');

    let addresses: string[] = [];
    let entity: string | null = null;

    if (addressesParam) {
      const raw = addressesParam
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean);
      const invalid = raw.filter((a) => !ADDRESS_RE.test(a));
      if (raw.length === 0 || invalid.length > 0) {
        return NextResponse.json(
          { success: false, error: `Invalid masternode address(es): ${invalid.join(', ') || 'none given'}` },
          { status: 400 },
        );
      }
      addresses = [...new Set(raw.map(normalizeAddress))];
    } else if (entityParam) {
      entity = entityParam.trim();
      const needle = entity.toLowerCase();
      const { labels } = listEntityLabels({ limit: 10_000 });
      addresses = labels
        .filter((l) => (l.entity ?? '').toLowerCase() === needle)
        .map((l) => l.address);
      if (addresses.length === 0) {
        return NextResponse.json(
          { success: false, error: `No labeled addresses found for entity "${entity}"` },
          { status: 404 },
        );
      }
    } else {
      return NextResponse.json(
        { success: false, error: 'Provide addresses=… or entity=… to select the fleet' },
        { status: 400 },
      );
    }

    if (addresses.length > MAX_FLEET_ADDRESSES) {
      return NextResponse.json(
        { success: false, error: `Fleet too large: ${addresses.length} addresses (max ${MAX_FLEET_ADDRESSES})` },
        { status: 400 },
      );
    }

    // Optional USD price feed — never fails the request.
    const quote = await getXdcPriceQuote();
    const priceUsd = quote.priceUsd;

    // ── Pull every node's persisted ledger ─────────────────────────────
    const byAddress = new Map<string, EpochReward[]>();
    let persisted = true;
    for (const address of addresses) {
      const rows: EpochReward[] = [];
      let hitUnmigrated = false;
      try {
        for await (const row of iterateEpochRewards(address, 500, range)) rows.push(row);
      } catch {
        hitUnmigrated = true; // defensive; iterateEpochRewards swallows 42P01/42703
      }
      // iterateEpochRewards yields nothing when the table is missing — a
      // per-node summarize probe distinguishes "no rows" from "unmigrated".
      const summary = await summarizeEpochRewards(address).catch(() => null);
      if (summary == null || hitUnmigrated) persisted = false;
      byAddress.set(address, await annotateRewardRows(rows, { tz, quote }));
    }

    // ── Exports ────────────────────────────────────────────────────────
    const subject = entity
      ? `Fleet: ${entity} (${addresses.length} nodes)`
      : `Fleet (${addresses.length} nodes)`;
    const filenameBase = entity
      ? `xdc-rewards-fleet-${entity.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`
      : 'xdc-rewards-fleet';

    if (format === 'csv') {
      const csv =
        aggregate === 'daily'
          ? buildDailyRewardsCsv(aggregateDaily([...byAddress.values()].flat()))
          : buildFleetRewardsCsv(byAddress, priceUsd);
      return new Response(csv, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filenameBase}.csv"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (format === 'pdf') {
      const pdf = buildRewardsPdf(byAddress, {
        subject,
        priceUsd,
        priceSource: quote.source,
      });
      return new Response(new Uint8Array(pdf), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${filenameBase}.pdf"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // ── JSON consolidated statement ────────────────────────────────────
    const nodes = [];
    const allRows: EpochReward[] = [];
    for (const [address, rows] of byAddress) {
      allRows.push(...rows);
      const totals = computeRewardTotals(rows, priceUsd);
      const shortfalls = (await listRewardShortfalls(address).catch(() => null)) ?? [];
      nodes.push({
        address,
        xdcAddress: toXdcAddress(address),
        epochCount: totals.epochCount,
        firstEpoch: totals.firstEpoch,
        lastEpoch: totals.lastEpoch,
        totalRewardWei: totals.totalRewardWei,
        totalRewardXdc: totals.totalRewardXdc,
        totalRewardUsd: totals.totalRewardUsd,
        shortfallCount: shortfalls.length,
        shortfalls,
      });
    }
    nodes.sort((a, b) => a.address.localeCompare(b.address));

    const fleetTotals = computeRewardTotals(allRows, priceUsd);

    return NextResponse.json(
      {
        success: true,
        data: {
          entity,
          nodeCount: addresses.length,
          nodes,
          totals: {
            ...fleetTotals,
            shortfallCount: nodes.reduce((sum, n) => sum + n.shortfallCount, 0),
          },
          persisted,
          tz,
          ...(aggregate === 'daily' ? { daily: aggregateDaily(allRows) } : {}),
          usdAvailable: priceUsd != null,
          priceUsd,
          priceSource: quote.source,
          priceFetchedAt: quote.fetchedAt,
          exportCsv: `/api/v1/fleet/rewards?format=csv&${addressesParam ? `addresses=${addressesParam}` : `entity=${encodeURIComponent(entity ?? '')}`}${dateQuery}`,
          exportPdf: `/api/v1/fleet/rewards?format=pdf&${addressesParam ? `addresses=${addressesParam}` : `entity=${encodeURIComponent(entity ?? '')}`}${dateQuery}`,
        },
        timestamp: new Date().toISOString(),
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
        },
      },
    );
  } catch (error: any) {
    console.error('Error building fleet reward statement:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build fleet reward statement' },
      { status: 500 },
    );
  }
}
