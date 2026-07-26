import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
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
  rewardWeiToUsd,
  REWARD_CSV_HEADERS,
  sumRewardWei,
  syncRewardsFromChain,
  weiToXdcString,
  EpochReward,
  RewardShortfall,
} from '@/lib/reward-ledger';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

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
 *   format=csv  — streamed CSV export of ALL recorded rows (no pagination)
 *   format=pdf  — PDF reward statement (epoch rows + totals + fiat provenance)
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
        return unauthorizedResponse(auth.error);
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
    const sinceEpoch = parseEpochParam('sinceEpoch');
    const untilEpoch = parseEpochParam('untilEpoch');
    if (Number.isNaN(sinceEpoch) || Number.isNaN(untilEpoch)) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceEpoch/untilEpoch filter' },
        { status: 400 },
      );
    }

    // Optional USD price feed — never fails the request.
    const quote = await getXdcPriceQuote();
    const priceUsd = quote.priceUsd;

    // CSV export: stream every recorded row (no pagination) — tax export.
    if (format === 'csv') {
      return streamRewardsCsv(address, priceUsd);
    }

    // PDF export: full-ledger statement with fiat provenance.
    if (format === 'pdf') {
      const rows: EpochReward[] = [];
      for await (const row of iterateEpochRewards(address)) rows.push(row);
      const pdf = buildRewardsPdf(new Map([[address, rows]]), {
        subject: `Masternode ${address}`,
        priceUsd,
        priceSource: quote.source,
      });
      return new Response(new Uint8Array(pdf), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="xdc-rewards-${address.slice(0, 10)}.pdf"`,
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

    // null => migration 117/151 not applied yet: degrade to chain-only payload.
    const persisted = result !== null;
    const rewards = result?.rewards ?? (chainAvailable ? chainRewards : []);
    const total = result?.total ?? rewards.length;
    const totals = computeRewardTotals(rewards, priceUsd);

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
          rewards: rewards.map((r) => ({
            ...r,
            rewardXdc: weiToXdcString(r.rewardWei),
            rewardUsd: rewardWeiToUsd(r.rewardWei, priceUsd),
            expectedRewardXdc:
              r.expectedRewardWei != null ? weiToXdcString(r.expectedRewardWei) : null,
            shortfallPct: computeShortfallPct(r.rewardWei, r.expectedRewardWei),
          })),
          totals,
          shortfalls,
          shortfallCount: shortfalls.length,
          chainAvailable,
          currentEpoch,
          persisted: persisted && chainPersisted,
          usdAvailable: priceUsd != null,
          priceUsd,
          priceSource: quote.source,
          priceFetchedAt: quote.fetchedAt,
          exportCsv: `/api/v1/masternodes/${address}/rewards?format=csv&live=0`,
          exportPdf: `/api/v1/masternodes/${address}/rewards?format=pdf&live=0`,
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

/**
 * Stream the full reward ledger for an address as CSV (RFC 4180, CRLF line
 * endings). Rows are pulled from the DB in pages via an async generator, so
 * memory stays flat regardless of ledger size. A trailing TOTAL row carries
 * bigint-exact wei sums for tax reconciliation.
 */
async function streamRewardsCsv(address: string, priceUsd: number | null): Promise<Response> {
  const encoder = new TextEncoder();
  const filename = `xdc-rewards-${address.slice(0, 10)}.csv`;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(REWARD_CSV_HEADERS.join(',') + '\r\n'));

        let count = 0;
        let totalWei = '0';
        let firstEpoch: number | null = null;
        let lastEpoch: number | null = null;

        for await (const row of iterateEpochRewards(address)) {
          controller.enqueue(
            encoder.encode(rewardRowToCsvLine(row, rewardWeiToUsd(row.rewardWei, priceUsd)) + '\r\n'),
          );
          totalWei = sumRewardWei([totalWei, row.rewardWei]);
          firstEpoch = firstEpoch == null ? row.epoch : Math.min(firstEpoch, row.epoch);
          lastEpoch = lastEpoch == null ? row.epoch : Math.max(lastEpoch, row.epoch);
          count++;
        }

        if (count > 0) {
          const totalsLine = [
            'TOTAL',
            '',
            '',
            totalWei,
            weiToXdcString(totalWei),
            rewardWeiToUsd(totalWei, priceUsd) ?? '',
            '',
            '',
            `${count} epochs`,
            firstEpoch != null && lastEpoch != null ? `epochs ${firstEpoch}-${lastEpoch}` : '',
          ]
            .map(csvEscapeField)
            .join(',');
          controller.enqueue(encoder.encode(totalsLine + '\r\n'));
        }

        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
