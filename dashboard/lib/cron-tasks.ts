/**
 * Task bodies shared by the /api/cron/* routes and the (default-off)
 * background-jobs entries (#1096). Moved verbatim from the routes; the routes
 * keep CRON_SECRET auth and response shaping.
 */
import { queryAll } from '@/lib/db';
import { buildDecentralizationReport } from '@/lib/decentralization';
import {
  collectDecentralizationInputs,
  SNAPSHOT_COLUMNS,
  snapshotParams,
} from '@/lib/decentralization-db';
import { buildSnapshotRows, type AdoptionNodeInput } from '@/lib/client-adoption';
import { collectDeveloperActivity, getDeveloperActivityConfig } from '@/lib/developer-activity';
import { collectPeerChainFundamentals, getPeerChains } from '@/lib/defillama';
import {
  buildDailyEconomicsReport,
  fetchXdcMarketChart,
  type DailyChainRow,
  type MarketChartPoint,
} from '@/lib/network-economics';

/** Operator-configured share of fees treated as burned (0..1, default 0). */
function burnFractionFromEnv(): number {
  const raw = parseFloat(process.env.XDC_FEE_BURN_FRACTION ?? '');
  if (!Number.isFinite(raw)) return 0;
  return Math.min(1, Math.max(0, raw));
}

/** Roll market-chart points up to one row per UTC day (last point wins). */
function rollupMarketChartByDay(points: MarketChartPoint[]) {
  const byDay = new Map<string, MarketChartPoint>();
  for (const point of points) {
    byDay.set(new Date(point.time).toISOString().slice(0, 10), point);
  }
  return Array.from(byDay.entries()).map(([day, point]) => ({ day, point }));
}

/** XDC mainnet (51 = apothem) — matches lib/chain-indexer.ts INDEXED_CHAIN_IDS. */
export const NETWORK_ECONOMICS_DEFAULT_CHAIN_ID = 50;

/** Returns null when the market feed has no usable points (route maps to 502). */
export async function runNetworkEconomics(days: number, chainId: number) {
  // 1. Market feed → skynet.xdc_price_daily.
  const marketPoints = await fetchXdcMarketChart(days);
  if (marketPoints.length === 0) {
    console.warn('[NetworkEconomics] CoinGecko returned no usable price points');
    return null;
  }
  const priceByDay = rollupMarketChartByDay(marketPoints);
  for (const { day, point } of priceByDay) {
    await queryAll(
      `INSERT INTO skynet.xdc_price_daily
         (price_day, price_usd, market_cap_usd, volume_24h_usd, source)
       VALUES ($1, $2, $3, $4, 'coingecko')
       ON CONFLICT (price_day) DO UPDATE SET
         price_usd = EXCLUDED.price_usd,
         market_cap_usd = EXCLUDED.market_cap_usd,
         volume_24h_usd = EXCLUDED.volume_24h_usd,
         source = EXCLUDED.source,
         snapshot_at = NOW()`,
      [day, point.priceUsd, point.marketCapUsd, point.volumeUsd]
    );
  }

  // 2. Chain rollups → skynet.network_economics_daily.
  const chainDays = await queryAll(
    `SELECT
       TO_CHAR(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
       COUNT(*)::int as "blockCount",
       COALESCE(SUM(tx_count), 0)::bigint as "txCount",
       COALESCE(SUM(gas_used), 0)::float8 as "gasUsed",
       MIN(number)::int as "firstBlock",
       MAX(number)::int as "lastBlock"
     FROM skynet.chain_blocks
     WHERE chain_id = $1
       AND timestamp IS NOT NULL
       AND timestamp > NOW() - $2::interval
     GROUP BY 1
     ORDER BY 1`,
    [chainId, `${days} days`]
  );

  const gasPriceByDay = await queryAll(
    `SELECT
       TO_CHAR(collected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
       AVG((metrics->>'gasPrice')::numeric)::float8 as "avgGasPriceGwei"
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - $1::interval
       AND (metrics->>'gasPrice')::numeric > 0
     GROUP BY 1
     ORDER BY 1`,
    [`${days} days`]
  );

  // Epoch rewards attributed to the day of the epoch checkpoint block
  // (checkpoint_block = epoch * 900, migration 117). Rewards whose
  // checkpoint block is not indexed are skipped rather than misdated.
  const rewardsByDay = await queryAll(
    `SELECT
       TO_CHAR(b.timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
       SUM(r.reward_wei)::text as "rewardWei"
     FROM skynet.reward_ledger r
     JOIN skynet.chain_blocks b
       ON b.chain_id = $1 AND b.number = r.checkpoint_block
     WHERE b.timestamp IS NOT NULL
       AND b.timestamp > NOW() - $2::interval
     GROUP BY 1
     ORDER BY 1`,
    [chainId, `${days} days`]
  );

  const economics = buildDailyEconomicsReport({
    days: (chainDays as any[]).map(
      (row): DailyChainRow => ({
        day: row.day,
        blockCount: Number(row.blockCount) || 0,
        txCount: Number(row.txCount) || 0,
        gasUsed: Number(row.gasUsed) || 0,
        firstBlock: row.firstBlock != null ? Number(row.firstBlock) : null,
        lastBlock: row.lastBlock != null ? Number(row.lastBlock) : null,
      })
    ),
    rewardsByDay: (rewardsByDay as any[]).map((row) => ({
      day: row.day,
      rewardWei: String(row.rewardWei ?? '0'),
    })),
    avgGasPriceByDay: (gasPriceByDay as any[]).map((row) => ({
      day: row.day,
      avgGasPriceGwei: Number(row.avgGasPriceGwei),
    })),
    priceByDay: priceByDay.map(({ day, point }) => ({ day, priceUsd: point.priceUsd })),
    burnFraction: burnFractionFromEnv(),
  });

  for (const row of economics) {
    await queryAll(
      `INSERT INTO skynet.network_economics_daily
         (day, epoch_start, epoch_end, block_count, tx_count, gas_used,
          avg_gas_price_gwei, fees_xdc, fees_usd, rewards_xdc, rewards_usd,
          burned_xdc, burned_usd, net_issuance_xdc, price_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (day) DO UPDATE SET
         epoch_start = EXCLUDED.epoch_start,
         epoch_end = EXCLUDED.epoch_end,
         block_count = EXCLUDED.block_count,
         tx_count = EXCLUDED.tx_count,
         gas_used = EXCLUDED.gas_used,
         avg_gas_price_gwei = EXCLUDED.avg_gas_price_gwei,
         fees_xdc = EXCLUDED.fees_xdc,
         fees_usd = EXCLUDED.fees_usd,
         rewards_xdc = EXCLUDED.rewards_xdc,
         rewards_usd = EXCLUDED.rewards_usd,
         burned_xdc = EXCLUDED.burned_xdc,
         burned_usd = EXCLUDED.burned_usd,
         net_issuance_xdc = EXCLUDED.net_issuance_xdc,
         price_usd = EXCLUDED.price_usd,
         computed_at = NOW()`,
      [
        row.day,
        row.epochStart,
        row.epochEnd,
        row.blockCount,
        row.txCount,
        row.gasUsed,
        row.avgGasPriceGwei,
        row.feesXdc,
        row.feesUsd,
        row.rewardsXdc,
        row.rewardsUsd,
        row.burnedXdc,
        row.burnedUsd,
        row.netIssuanceXdc,
        row.priceUsd,
      ]
    );
  }

return { priceDays: priceByDay.length, economicsDays: economics.length };
}

/** `fundamentals` is empty when no peer chain matched the DefiLlama payload (route maps to 502). */
export async function runPeerFundamentals() {
  const peerChains = getPeerChains();
  const fundamentals = await collectPeerChainFundamentals(peerChains);
  if (fundamentals.length === 0) return { fundamentals, peerChains };

  for (const row of fundamentals) {
    await queryAll(
      `INSERT INTO skynet.peer_chain_fundamentals
         (snapshot_day, chain, tvl_usd, tvl_rank, share_of_peer_tvl, tvl_vs_median)
       VALUES (CURRENT_DATE, $1, $2, $3, $4, $5)
       ON CONFLICT (snapshot_day, chain) DO UPDATE SET
         snapshot_at = EXCLUDED.snapshot_at,
         tvl_usd = EXCLUDED.tvl_usd,
         tvl_rank = EXCLUDED.tvl_rank,
         share_of_peer_tvl = EXCLUDED.share_of_peer_tvl,
         tvl_vs_median = EXCLUDED.tvl_vs_median`,
      [row.chain, row.tvl, row.rank, row.shareOfPeerTvl, row.tvlVsMedian]
    );
  }
  return { fundamentals, peerChains };
}

export async function runDecentralizationSnapshot() {
  const inputs = await collectDecentralizationInputs();
  const report = buildDecentralizationReport(inputs);

  // $1..$18 match snapshotParams(); snapshot_day uses CURRENT_DATE.
  const placeholders = snapshotParams(report)
    .map((_, i) => `$${i + 1}`)
    .join(', ');
  await queryAll(
    `INSERT INTO skynet.decentralization_snapshots (${SNAPSHOT_COLUMNS})
     VALUES (CURRENT_DATE, ${placeholders})
     ON CONFLICT (snapshot_day) DO UPDATE SET
       snapshot_at = EXCLUDED.snapshot_at,
       masternode_count = EXCLUDED.masternode_count,
       total_stake_xdc = EXCLUDED.total_stake_xdc,
       nakamoto_coefficient = EXCLUDED.nakamoto_coefficient,
       supermajority_coefficient = EXCLUDED.supermajority_coefficient,
       stake_gini = EXCLUDED.stake_gini,
       geo_hhi = EXCLUDED.geo_hhi,
       geo_top_country = EXCLUDED.geo_top_country,
       geo_top_country_share = EXCLUDED.geo_top_country_share,
       asn_hhi = EXCLUDED.asn_hhi,
       top_asn = EXCLUDED.top_asn,
       top_asn_share = EXCLUDED.top_asn_share,
       client_count = EXCLUDED.client_count,
       dominant_client = EXCLUDED.dominant_client,
       dominant_client_share = EXCLUDED.dominant_client_share,
       censorship_score = EXCLUDED.censorship_score,
       peers_counted = EXCLUDED.peers_counted,
       nodes_counted = EXCLUDED.nodes_counted`,
    snapshotParams(report) as any[]
  );
  return report;
}

/** "Live" = reported within this window; matches the adoption endpoint. */
const LIVE_WINDOW = '15 minutes';

export async function runClientVersionSnapshot() {
  const rows = await queryAll(
    `SELECT name, chain_id, client_type, client_version
     FROM skynet.v_stats_nodes
     WHERE last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'`
  );

  const nodes: Array<AdoptionNodeInput & { name: string | null }> = rows.map((r: any) => ({
    name: r.name ?? null,
    chainId: r.chain_id != null ? Number(r.chain_id) : null,
    clientType: r.client_type ?? null,
    clientVersion: r.client_version ?? null,
  }));

  const snapshots = buildSnapshotRows(nodes);

  let written = 0;
  for (const s of snapshots) {
    await queryAll(
      `INSERT INTO skynet.client_version_snapshots
         (snapshot_day, snapshot_at, chain_id, client_key, version, node_count, source)
       VALUES (CURRENT_DATE, NOW(), $1, $2, $3, $4, $5)
       ON CONFLICT (snapshot_day, chain_id, client_key, version, source)
       DO UPDATE SET node_count = EXCLUDED.node_count, snapshot_at = NOW()`,
      [s.chainId, s.clientKey, s.version, s.nodeCount, s.source]
    );
    written += 1;
  }
  return { written, nodesCounted: nodes.length };
}

/** Trailing window summarized per snapshot run. */
const DEVELOPER_ACTIVITY_WINDOW_HOURS = 24;

export async function runDeveloperActivity() {
  const { org, token } = getDeveloperActivityConfig();
  const since = new Date(Date.now() - DEVELOPER_ACTIVITY_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
  const summary = await collectDeveloperActivity(org, since, { token });

  await queryAll(
    `INSERT INTO skynet.developer_activity_snapshots
       (snapshot_day, org, commits, active_developers, repos_tracked, repos_active)
     VALUES (CURRENT_DATE, $1, $2, $3, $4, $5)
     ON CONFLICT (snapshot_day) DO UPDATE SET
       snapshot_at = EXCLUDED.snapshot_at,
       org = EXCLUDED.org,
       commits = EXCLUDED.commits,
       active_developers = EXCLUDED.active_developers,
       repos_tracked = EXCLUDED.repos_tracked,
       repos_active = EXCLUDED.repos_active`,
    [summary.org, summary.commits, summary.activeDevelopers, summary.reposTracked, summary.reposActive]
  );
  return { summary, since };
}

/** Runs skynet.cleanup_old_metrics() and logs to maintenance_log. Null when the function returned no row. */
export async function runCleanup() {
  const result = await queryAll('SELECT * FROM skynet.cleanup_old_metrics()');
  if (!result || result.length === 0) return null;
  const { metrics_deleted, peers_deleted, incidents_archived } = result[0];
  await queryAll(
    `INSERT INTO skynet.maintenance_log
     (operation, metrics_deleted, peers_deleted, incidents_archived)
     VALUES ('cleanup_old_data', $1, $2, $3)`,
    [metrics_deleted, peers_deleted, incidents_archived]
  );
  return { metrics_deleted, peers_deleted, incidents_archived };
}
