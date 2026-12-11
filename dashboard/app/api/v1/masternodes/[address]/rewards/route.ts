import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  buildRewardsPdf,
  computeRewardTotals,
  computeShortfallPct,
  csvEscapeField,
  getXdcPriceQuote,
  iterateEpochRewards,
  listEpochRewards,
  listRewardShortfalls,
  normalizeAddress,
  rewardRowToCsvLine,
  rowRewardUsd,
  REWARD_CSV_HEADERS,
  syncRewardsFromChain,
  weiToXdcString,
  EpochReward,
  RewardShortfall,
} from '@/lib/reward-ledger';
import { toXdcAddress } from '@/lib/ui-utils';
import {
  aggregateDaily,
  annotateRewardRows,
  buildDailyRewardsCsv,
  dateRangeToEpochs,
  parseDateParam,
  resolveTimezone,
  StatementUnavailableError,
} from '@/lib/reward-statement';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/** Filename suffix for range-scoped exports, e.g. "-e11990-12000". */
function rangeFilenameSuffix(sinceEpoch: number | null, untilEpoch: number | null): string {
  if (sinceEpoch == null && untilEpoch == null) return '';
  return `-e${sinceEpoch ?? ''}-${untilEpoch ?? ''}`;
}

/**
 * GET /api/v1/masternodes/[address]/rewards
 * Operator reward ledger + tax export (Epic #477).
 *
 * Returns per-epoch reward rows for a masternode coinbase address. On each
 * request a best-effort chain sync (XDPoS_getRewardByHash at recent epoch
 * checkpoints) refreshes skynet.reward_ledger (migration 117); the response
 * is then served from the persisted ledger.
 *
 * Query params:
 *   page, limit (<=500), sinceEpoch, untilEpoch — JSON listing filters
 *   live=0      — skip the chain sync (serve ledger only)
 *   epochs=N    — how many recent epochs to sync (default 10, max 30)
 *   format=csv  — streamed CSV export (no pagination); sinceEpoch/untilEpoch
 *                 scope the statement to an epoch range (#738)
 *   format=pdf  — PDF reward statement over the same rows and epoch range
 *                 (epoch rows + totals + fiat provenance)
 *   from, to    — inclusive calendar dates (YYYY-MM-DD) mapped to an epoch
 *                 range in `tz` (IANA name, default UTC; 400 when invalid).
 *                 Intersected with sinceEpoch/untilEpoch when both are given (#1163)
 *   aggregate=daily — group rows per local day (JSON `daily`, CSV daily totals)
 *   Every row carries rewardDay, priceUsd (that day's xdc_price_daily price;
 *   spot fallback marked priceSource `spot:*`, else `unavailable`).
 *   /efficiency — reward efficiency score: realized vs theoretical with
 *                 miss-cost attribution (Issue #738)
 *
 * Degrades gracefully: when the RPC is unreachable the response serves the
 * recorded ledger with `chainAvailable: false`; when migration 117/151 has
 * not been applied it serves chain-only data with `persisted: false`. USD
 * values are null when the optional price feed is unavailable
 * (`usdAvailable: false`).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    // Authenticate request (dashboard reads allowed, matching other v1 GETs)
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { address: rawAddress } = await params;
    if (!rawAddress || !ADDRESS_RE.test(rawAddress)) {
      return NextResponse.json(
        { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
        { status: 400 },
      );
    }
    const address = normalizeAddress(rawAddress);

    const { searchParams } = new URL(request.url);
    const format = searchParams.get('format');
    const skipLive = searchParams.get('live') === '0';
    const epochsParam = parseInt(searchParams.get('epochs') || '10', 10) || 10;
    const epochsBack = Math.min(Math.max(epochsParam, 1), 30);

    const parseEpochParam = (name: string): number | null => {
      const value = searchParams.get(name);
      if (value == null) return null;
      const parsed = parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 0) return NaN;
      return parsed;
    };
    const sinceParam = parseEpochParam('sinceEpoch');
    const untilParam = parseEpochParam('untilEpoch');
    if (Number.isNaN(sinceParam) || Number.isNaN(untilParam)) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceEpoch/untilEpoch filter' },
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
    let sinceEpoch = sinceParam;
    let untilEpoch = untilParam;
    let epochMapping: 'indexed' | 'estimated' | null = null;
    if (from || to) {
      try {
        const mapped = await dateRangeToEpochs({ from, to, tz });
        epochMapping = mapped.mapping;
        if (mapped.sinceEpoch != null) {
          sinceEpoch = sinceEpoch == null ? mapped.sinceEpoch : Math.max(sinceEpoch, mapped.sinceEpoch);
        }
        if (mapped.untilEpoch != null) {
          untilEpoch = untilEpoch == null ? mapped.untilEpoch : Math.min(untilEpoch, mapped.untilEpoch);
        }
      } catch (error) {
        if (error instanceof StatementUnavailableError) {
          return NextResponse.json({ success: false, error: error.message }, { status: 503 });
        }
        throw error;
      }
    }
    const dateQuery =
      (from ? `&from=${from}` : '') + (to ? `&to=${to}` : '') + (from || to || searchParams.has('tz') ? `&tz=${encodeURIComponent(tz)}` : '');

    // Optional USD price feed — never fails the request.
    const quote = await getXdcPriceQuote();
    const priceUsd = quote.priceUsd;

    // CSV export: stream recorded rows (no pagination) — tax export.
    // sinceEpoch/untilEpoch scope the statement to an epoch range (#738).
    if (format === 'csv') {
      const rows = await annotateRewardRows(
        await collectRows(address, { sinceEpoch: sinceEpoch ?? undefined, untilEpoch: untilEpoch ?? undefined }),
        { tz, quote },
      );
      return rewardsCsvResponse(address, rows, priceUsd, aggregate === 'daily', sinceEpoch, untilEpoch);
    }

    // PDF export: ledger statement with fiat provenance (same rows + range
    // as the CSV export, #738).
    if (format === 'pdf') {
      const range = { sinceEpoch: sinceEpoch ?? undefined, untilEpoch: untilEpoch ?? undefined };
      const rows = await annotateRewardRows(await collectRows(address, range), { tz, quote });
      const rangeLabel =
        sinceEpoch != null || untilEpoch != null
          ? ` (epochs ${sinceEpoch ?? '…'}-${untilEpoch ?? '…'})`
          : '';
      const pdf = buildRewardsPdf(new Map([[address, rows]]), {
        subject: `Masternode ${address}${rangeLabel}`,
        priceUsd,
        priceSource: quote.source,
      });
      return new Response(new Uint8Array(pdf), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="xdc-rewards-${address.slice(0, 10)}${rangeFilenameSuffix(sinceEpoch, untilEpoch)}.pdf"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const page = Math.max(parseInt(searchParams.get('page') || '1', 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '30', 10) || 30, 1), 500);

    // Best-effort chain sync — RPC failures must not fail the request.
    let chainAvailable = false;
    let chainPersisted = true;
    let currentEpoch: number | null = null;
    let chainRewards: EpochReward[] = [];
    let syncShortfalls: RewardShortfall[] = [];
    if (!skipLive) {
      try {
        const sync = await syncRewardsFromChain(address, epochsBack);
        chainAvailable = true;
        chainPersisted = sync.persisted;
        currentEpoch = sync.currentEpoch;
        chainRewards = sync.rewards;
        syncShortfalls = sync.shortfalls;
      } catch (error) {
        console.warn('Reward ledger: chain sync unavailable:', (error as Error).message);
      }
    }

    const result = await listEpochRewards(address, {
      limit,
      offset: (page - 1) * limit,
      sinceEpoch: sinceEpoch ?? undefined,
      untilEpoch: untilEpoch ?? undefined,
    });

    // Range-scoped export links (#738): the CSV/PDF statements and the
    // efficiency endpoint honor the same sinceEpoch/untilEpoch filter.
    const rangeQuery =
      (sinceEpoch != null ? `&sinceEpoch=${sinceEpoch}` : '') +
      (untilEpoch != null ? `&untilEpoch=${untilEpoch}` : '') +
      dateQuery;

    // null => migration 117/151 not applied yet: degrade to chain-only payload.
    const persisted = result !== null;
    const rewards = result?.rewards ?? (chainAvailable ? chainRewards : []);
    const total = result?.total ?? rewards.length;
    const pricedRewards = await annotateRewardRows(rewards, { tz, quote });
    const totals = computeRewardTotals(pricedRewards, priceUsd);
    const daily =
      aggregate === 'daily'
        ? aggregateDaily(
            await annotateRewardRows(
              await collectRows(address, {
                sinceEpoch: sinceEpoch ?? undefined,
                untilEpoch: untilEpoch ?? undefined,
              }),
              { tz, quote },
            ),
          )
        : undefined;

    // Shortfall history: persisted table when migrated, else this sync's
    // in-memory detections. Degrades to [] without failing the request.
    const recordedShortfalls = persisted ? await listRewardShortfalls(address).catch(() => null) : null;
    const shortfalls = recordedShortfalls ?? syncShortfalls;

    return NextResponse.json(
      {
        success: true,
        data: {
          address,
          xdcAddress: toXdcAddress(address),
          rewards: pricedRewards.map((r) => ({
            ...r,
            rewardXdc: weiToXdcString(r.rewardWei),
            rewardUsd: rowRewardUsd(r, priceUsd),
            expectedRewardXdc:
              r.expectedRewardWei != null ? weiToXdcString(r.expectedRewardWei) : null,
            shortfallPct: computeShortfallPct(r.rewardWei, r.expectedRewardWei),
          })),
          totals,
          shortfalls,
          shortfallCount: shortfalls.length,
          tz,
          epochMapping,
          ...(daily ? { daily } : {}),
          chainAvailable,
          currentEpoch,
          persisted: persisted && chainPersisted,
          usdAvailable: priceUsd != null,
          priceUsd,
          priceSource: quote.source,
          priceFetchedAt: quote.fetchedAt,
          exportCsv: `/api/v1/masternodes/${address}/rewards?format=csv&live=0${rangeQuery}`,
          exportPdf: `/api/v1/masternodes/${address}/rewards?format=pdf&live=0${rangeQuery}`,
          efficiencyScore: `/api/v1/masternodes/${address}/rewards/efficiency?live=0${rangeQuery}`,
          reconciliation: `/api/v1/masternodes/${address}/rewards/reconciliation${rangeQuery ? `?${rangeQuery.slice(1)}` : ''}`,
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.max(Math.ceil(total / limit), 1),
          },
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
    console.error('Error fetching masternode rewards:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch masternode rewards' },
      { status: 500 },
    );
  }
}

async function collectRows(
  address: string,
  range: { sinceEpoch?: number; untilEpoch?: number },
): Promise<EpochReward[]> {
  const rows: EpochReward[] = [];
  for await (const row of iterateEpochRewards(address, 500, range)) rows.push(row);
  return rows;
}

/**
 * Reward ledger for an address as CSV (RFC 4180, CRLF line endings). Each row
 * carries its reward day and per-day price (#1163). A trailing TOTAL row
 * carries bigint-exact wei sums for tax reconciliation; `daily` swaps the
 * per-epoch rows for per-day totals. `sinceEpoch`/`untilEpoch` only scope the
 * file name (rows are already range-filtered).
 */
function rewardsCsvResponse(
  address: string,
  rows: EpochReward[],
  priceUsd: number | null,
  daily: boolean,
  sinceEpoch: number | null,
  untilEpoch: number | null,
): Response {
  const filename = `xdc-rewards-${address.slice(0, 10)}${rangeFilenameSuffix(sinceEpoch, untilEpoch)}${daily ? '-daily' : ''}.csv`;

  let body: string;
  if (daily) {
    body = buildDailyRewardsCsv(aggregateDaily(rows));
  } else {
    const lines: string[] = [REWARD_CSV_HEADERS.join(',')];
    for (const row of rows) lines.push(rewardRowToCsvLine(row, rowRewardUsd(row, priceUsd)));
    if (rows.length > 0) {
      const totals = computeRewardTotals(rows, priceUsd);
      lines.push(
        [
          'TOTAL',
          '',
          '',
          totals.totalRewardWei,
          totals.totalRewardXdc,
          totals.totalRewardUsd ?? '',
          '',
          '',
          `${rows.length} epochs`,
          totals.firstEpoch != null && totals.lastEpoch != null
            ? `epochs ${totals.firstEpoch}-${totals.lastEpoch}`
            : '',
          '',
          '',
          '',
        ]
          .map(csvEscapeField)
          .join(','),
      );
    }
    body = lines.join('\r\n') + '\r\n';
  }

  return new Response(body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
