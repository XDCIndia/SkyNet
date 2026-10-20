/**
 * Validator Scorecard Engine
 *
 * Composite public score for XDC masternode validators, combining:
 *   - Performance      (30%) — skynet.validator_performance (uptime, blocks, votes, QC)
 *   - Infrastructure   (25%) — skynet.nodes fleet node matched by coinbase (sync, peers, resources)
 *   - Security         (20%) — skynet.nodes.security_score / security_issues
 *   - Decentralization (15%) — geography + client diversity vs monitored fleet
 *   - Economics        (10%) — stake percentile + 30d stake trend
 *
 * Validators without a registered fleet node still receive a chain-data-only
 * score; missing components are excluded and weights renormalized.
 */
import { queryOne, queryAll } from '@/lib/db';
import { fetchMasternodeData, type MasternodeInfo } from '@/lib/masternode';
import { toXdcAddress, fromXdcAddress } from '@/lib/ui-utils';
import { scoreGrade, type ScoreGrade } from '@/lib/score-grades';
import { combineComponents, DEFAULT_STATUS_THRESHOLDS, type HealthStatus } from '@/lib/measured-contract';

export { scoreGrade };
export type { ScoreGrade };
export type { HealthStatus };

export const SCORE_WEIGHTS = {
  performance: 0.30,
  infrastructure: 0.25,
  security: 0.20,
  decentralization: 0.15,
  economics: 0.10,
} as const;

const PERF_EPOCHS = 10;
const STAKE_TREND_DAYS = 30;
const CACHE_TTL_MS = 60_000;

export interface PerformanceBreakdown {
  epochsAnalyzed: number;
  uptimePercent: number;
  blockProductionRate: number;
  voteParticipationPercent: number;
  qcContributionPercent: number;
  missedBlocks: number;
  gapBlocks: number;
}

export interface InfrastructureBreakdown {
  monitored: boolean;
  nodeId?: string;
  nodeName?: string;
  syncScore?: number;
  peerScore?: number;
  resourceScore?: number;
  blockHeight?: number;
  networkHead?: number;
  peerCount?: number;
  cpuPercent?: number;
  memoryPercent?: number;
  diskPercent?: number;
  clientType?: string;
}

export interface SecurityBreakdown {
  monitored: boolean;
  securityScore?: number;
  issues?: string[];
}

export interface DecentralizationBreakdown {
  monitored: boolean;
  country?: string;
  city?: string;
  geographyScore?: number;
  clientDiversityScore?: number;
  sameCountryShare?: number;
  sameClientShare?: number;
}

export interface EconomicsBreakdown {
  stakeXdc: number;
  stakePercentile: number;
  stakeTrend30dPct: number | null;
  voterCount: number | null;
  commissionPct: null;
  delegatorApyPct: null;
}

export interface ScoreComponent<T> {
  available: boolean;
  score: number | null;
  weight: number;
  /**
   * Required (by convention, mirrors lib/measured-contract.ts's
   * ComponentInput) whenever `available` is false — why there is nothing to
   * score. #883: skynet.validator_performance is a confirmed no-writer gap
   * table, so `performance.available === false` always carries one.
   */
  unmeasuredReason?: string;
  breakdown: T;
}

export interface ValidatorScorecard {
  address: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized';
  owner?: string;
  ownerXdc?: string;
  stake?: string;
  rank: number | null;
  composite: number;
  grade: ScoreGrade;
  /**
   * #883: combineComponents()'s honest verdict over the same five
   * components as `composite`/`grade` — 'unknown' when a majority of the
   * design weight is unmeasured (e.g. an unmonitored validator, where
   * performance is also always unmeasured per #883), never a verdict
   * computed from a measured minority. Named distinctly from `status`
   * above (that one is the validator's on-chain active/standby/penalized
   * state, not a data-confidence signal).
   */
  scoreHealth: HealthStatus;
  monitored: boolean;
  components: {
    performance: ScoreComponent<PerformanceBreakdown>;
    infrastructure: ScoreComponent<InfrastructureBreakdown>;
    security: ScoreComponent<SecurityBreakdown>;
    decentralization: ScoreComponent<DecentralizationBreakdown>;
    economics: ScoreComponent<EconomicsBreakdown>;
  };
  generatedAt: string;
}

export interface ScorecardHistoryPoint {
  date: string;
  epoch: number | null;
  overallScore: number | null;
  uptimePercent: number | null;
  voteParticipationPercent: number | null;
  qcContributionPercent: number | null;
  stakeXdc: number | null;
}

const scorecardCache = new Map<string, { data: ValidatorScorecard; ts: number }>();

export function normalizeValidatorAddress(input: string): string | null {
  const raw = (input || '').trim().toLowerCase();
  const hex = raw.startsWith('xdc') ? fromXdcAddress(raw) : raw;
  if (!/^0x[0-9a-f]{40}$/.test(hex)) return null;
  return hex;
}

const clamp = (v: number, min = 0, max = 100) => Math.min(max, Math.max(min, v));
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

function findValidator(data: Awaited<ReturnType<typeof fetchMasternodeData>>, address: string): MasternodeInfo | null {
  const all = [...data.masternodes, ...data.standbynodes, ...data.penalized];
  return all.find((m) => m.address.toLowerCase() === address) || null;
}

function stakeRank(data: Awaited<ReturnType<typeof fetchMasternodeData>>, address: string): number | null {
  const all = [...data.masternodes, ...data.standbynodes, ...data.penalized]
    .map((m) => ({ address: m.address.toLowerCase(), stake: parseFloat((m.stake || '0').replace(/,/g, '')) || 0 }))
    .sort((a, b) => b.stake - a.stake);
  const idx = all.findIndex((m) => m.address === address);
  return idx >= 0 ? idx + 1 : null;
}

function stakePercentile(data: Awaited<ReturnType<typeof fetchMasternodeData>>, address: string): number {
  const stakes = [...data.masternodes, ...data.standbynodes, ...data.penalized]
    .map((m) => ({ address: m.address.toLowerCase(), stake: parseFloat((m.stake || '0').replace(/,/g, '')) || 0 }))
    .filter((s) => s.stake > 0)
    .sort((a, b) => a.stake - b.stake);
  if (stakes.length === 0) return 0;
  const idx = stakes.findIndex((s) => s.address === address);
  if (idx < 0) return 0;
  return (idx / (stakes.length - 1 || 1)) * 100;
}

async function getPerformanceBreakdown(address: string): Promise<ScoreComponent<PerformanceBreakdown>> {
  const rows = await queryAll(
    `SELECT
       COUNT(*)::int AS epochs,
       AVG(uptime_percent) AS uptime,
       AVG(block_production_rate) AS production_rate,
       AVG(vote_participation_percent) AS vote_pct,
       AVG(qc_contribution_percent) AS qc_pct,
       SUM(missed_blocks)::int AS missed_blocks,
       SUM(gap_blocks_created)::int AS gap_blocks
     FROM (
       SELECT *
       FROM skynet.validator_performance
       WHERE LOWER(address) = $1
       ORDER BY calculated_at DESC
       LIMIT $2
     ) recent`,
    [address, PERF_EPOCHS]
  );

  const r = rows[0];
  if (!r || r.epochs === 0) {
    return {
      available: false,
      score: null,
      weight: SCORE_WEIGHTS.performance,
      // #883: skynet.validator_performance has no writer anywhere in the
      // repo (app code, migrations, or a DB function) — confirmed empty in
      // production. This is never "this validator has no history yet" (a
      // per-validator fact); it is true for every validator, always, until
      // the agent's consensus-metrics collection is actually implemented.
      unmeasuredReason:
        'validator_performance has no writer — no epoch performance data has ever been recorded for any validator (#883).',
      breakdown: {
        epochsAnalyzed: 0,
        uptimePercent: 0,
        blockProductionRate: 0,
        voteParticipationPercent: 0,
        qcContributionPercent: 0,
        missedBlocks: 0,
        gapBlocks: 0,
      },
    };
  }

  const uptime = clamp(num(r.uptime));
  const production = clamp(num(r.production_rate));
  const votes = clamp(num(r.vote_pct));
  const qc = clamp(num(r.qc_pct));
  const score = 0.35 * uptime + 0.25 * production + 0.25 * votes + 0.15 * qc;

  return {
    available: true,
    score: clamp(score),
    weight: SCORE_WEIGHTS.performance,
    breakdown: {
      epochsAnalyzed: r.epochs,
      uptimePercent: Math.round(uptime * 100) / 100,
      blockProductionRate: Math.round(production * 100) / 100,
      voteParticipationPercent: Math.round(votes * 100) / 100,
      qcContributionPercent: Math.round(qc * 100) / 100,
      missedBlocks: r.missed_blocks,
      gapBlocks: r.gap_blocks,
    },
  };
}

interface FleetNodeRow {
  id: string;
  name: string;
  block_height: string | null;
  peer_count: number | null;
  cpu_percent: number | null;
  memory_percent: number | null;
  disk_percent: number | null;
  security_score: number | null;
  security_issues: unknown;
  last_seen: string | null;
  location_country: string | null;
  location_city: string | null;
  client_type: string | null;
  network: string | null;
}

async function getFleetNode(address: string, network: string): Promise<FleetNodeRow | null> {
  return queryOne<FleetNodeRow>(
    `SELECT id, name, block_height, peer_count, cpu_percent, memory_percent, disk_percent,
            security_score, security_issues, last_seen, location_country, location_city, client_type, network
     FROM skynet.nodes
     WHERE LOWER(coinbase) = $1 AND is_active = true
       AND ($2 = 'all' OR network = $2 OR network IS NULL)
     ORDER BY last_seen DESC NULLS LAST
     LIMIT 1`,
    [address, network]
  );
}

async function getInfrastructureBreakdown(
  node: FleetNodeRow | null
): Promise<ScoreComponent<InfrastructureBreakdown>> {
  if (!node) {
    return {
      available: false,
      score: null,
      weight: SCORE_WEIGHTS.infrastructure,
      breakdown: { monitored: false },
    };
  }

  const headRow = await queryOne<{ max: string | null }>(
    `SELECT MAX(block_height) AS max FROM skynet.nodes WHERE ($1 = 'all' OR network = $1 OR network IS NULL)`,
    [node.network || 'mainnet']
  );
  const head = Number(headRow?.max ?? 0);
  const height = Number(node.block_height ?? 0);
  const gap = Math.max(0, head - height);
  const syncScore = clamp(100 * Math.max(0, 1 - gap / 1000));
  const peerScore = clamp(Math.min(1, (node.peer_count ?? 0) / 10) * 100);

  const cpu = num(node.cpu_percent);
  const mem = num(node.memory_percent);
  const disk = num(node.disk_percent);
  const resourceScore = clamp(100 - (0.3 * cpu + 0.3 * mem + 0.4 * disk));

  const score = 0.4 * syncScore + 0.3 * peerScore + 0.3 * resourceScore;

  return {
    available: true,
    score: clamp(score),
    weight: SCORE_WEIGHTS.infrastructure,
    breakdown: {
      monitored: true,
      nodeId: node.id,
      nodeName: node.name,
      syncScore: Math.round(syncScore * 100) / 100,
      peerScore: Math.round(peerScore * 100) / 100,
      resourceScore: Math.round(resourceScore * 100) / 100,
      blockHeight: height,
      networkHead: head,
      peerCount: node.peer_count ?? 0,
      cpuPercent: node.cpu_percent ?? undefined,
      memoryPercent: node.memory_percent ?? undefined,
      diskPercent: node.disk_percent ?? undefined,
      clientType: node.client_type ?? undefined,
    },
  };
}

function getSecurityBreakdown(node: FleetNodeRow | null): ScoreComponent<SecurityBreakdown> {
  if (!node || node.security_score === null || node.security_score === undefined) {
    return {
      available: false,
      score: null,
      weight: SCORE_WEIGHTS.security,
      breakdown: { monitored: false },
    };
  }

  let issues: string[] = [];
  const raw = node.security_issues;
  if (Array.isArray(raw)) {
    issues = raw.map((i) => (typeof i === 'string' ? i : (i as { title?: string; message?: string })?.title || (i as { message?: string })?.message || String(i)));
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        issues = parsed.map((i) => (typeof i === 'string' ? i : String(i)));
      }
    } catch {
      issues = [raw];
    }
  }

  return {
    available: true,
    score: clamp(num(node.security_score)),
    weight: SCORE_WEIGHTS.security,
    breakdown: {
      monitored: true,
      securityScore: clamp(num(node.security_score)),
      issues,
    },
  };
}

async function getDecentralizationBreakdown(
  node: FleetNodeRow | null,
  network: string
): Promise<ScoreComponent<DecentralizationBreakdown>> {
  if (!node || !node.location_country) {
    return {
      available: false,
      score: null,
      weight: SCORE_WEIGHTS.decentralization,
      breakdown: { monitored: false },
    };
  }

  const dist = await queryAll<{ location_country: string | null; client_type: string | null; count: string }>(
    `SELECT location_country, client_type, COUNT(*)::text AS count
     FROM skynet.nodes
     WHERE is_active = true AND ($1 = 'all' OR network = $1 OR network IS NULL)
     GROUP BY location_country, client_type`,
    [network]
  );

  const total = dist.reduce((s, r) => s + Number(r.count), 0) || 1;
  const sameCountry = dist
    .filter((r) => r.location_country === node.location_country)
    .reduce((s, r) => s + Number(r.count), 0);
  const sameClient = dist
    .filter((r) => (r.client_type || 'unknown') === (node.client_type || 'unknown'))
    .reduce((s, r) => s + Number(r.count), 0);

  const sameCountryShare = sameCountry / total;
  const sameClientShare = sameClient / total;
  const geographyScore = clamp(100 * (1 - sameCountryShare));
  const clientDiversityScore = clamp(100 * (1 - sameClientShare));
  const score = 0.5 * geographyScore + 0.5 * clientDiversityScore;

  return {
    available: true,
    score: clamp(score),
    weight: SCORE_WEIGHTS.decentralization,
    breakdown: {
      monitored: true,
      country: node.location_country,
      city: node.location_city ?? undefined,
      geographyScore: Math.round(geographyScore * 100) / 100,
      clientDiversityScore: Math.round(clientDiversityScore * 100) / 100,
      sameCountryShare: Math.round(sameCountryShare * 1000) / 1000,
      sameClientShare: Math.round(sameClientShare * 1000) / 1000,
    },
  };
}

async function getStakeTrend(address: string): Promise<number | null> {
  const rows = await queryAll<{ stake_xdc: string | null; collected_at: string }>(
    `SELECT stake_xdc, collected_at
     FROM skynet.masternode_snapshots
     WHERE chain_id = 50 AND LOWER(address) = $1 AND collected_at > NOW() - ($2 || ' days')::interval
     ORDER BY collected_at ASC`,
    [address, String(STAKE_TREND_DAYS)]
  );
  if (rows.length < 2) return null;
  const firstRow = rows[0];
  const lastRow = rows[rows.length - 1];
  if (!firstRow || !lastRow) return null;
  const first = Number(firstRow.stake_xdc ?? 0);
  const last = Number(lastRow.stake_xdc ?? 0);
  if (!first) return null;
  return Math.round(((last - first) / first) * 10000) / 100;
}

async function getEconomicsBreakdown(
  info: MasternodeInfo,
  data: Awaited<ReturnType<typeof fetchMasternodeData>>,
  address: string
): Promise<ScoreComponent<EconomicsBreakdown>> {
  const stakeXdc = parseFloat((info.stake || '0').replace(/,/g, '')) || 0;
  const percentile = stakePercentile(data, address);
  const trend = await getStakeTrend(address);

  const stakeScore = clamp(percentile);
  const trendScore = trend === null ? 50 : clamp(50 + trend * 2);
  const score = 0.7 * stakeScore + 0.3 * trendScore;

  return {
    available: true,
    score: clamp(score),
    weight: SCORE_WEIGHTS.economics,
    breakdown: {
      stakeXdc,
      stakePercentile: Math.round(percentile * 100) / 100,
      stakeTrend30dPct: trend,
      voterCount: info.voterCount ?? null,
      commissionPct: null,
      delegatorApyPct: null,
    },
  };
}

export async function getValidatorScorecard(
  addressInput: string,
  network = 'mainnet'
): Promise<ValidatorScorecard | null> {
  const address = normalizeValidatorAddress(addressInput);
  if (!address) return null;

  const cacheKey = `${network}:${address}`;
  const cached = scorecardCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const data = await fetchMasternodeData(undefined, network);
  const info = findValidator(data, address);
  if (!info) return null;

  const node = await getFleetNode(address, network);

  const [performance, infrastructure, decentralization, economics] = await Promise.all([
    getPerformanceBreakdown(address),
    getInfrastructureBreakdown(node),
    getDecentralizationBreakdown(node, network),
    getEconomicsBreakdown(info, data, address),
  ]);
  const security = getSecurityBreakdown(node);

  const components = { performance, infrastructure, security, decentralization, economics };

  let weightSum = 0;
  let scoreSum = 0;
  for (const c of Object.values(components)) {
    if (c.available && c.score !== null) {
      weightSum += c.weight;
      scoreSum += c.weight * c.score;
    }
  }
  const composite = weightSum > 0 ? clamp(scoreSum / weightSum) : 0;

  // #883: run the same five components through the shared measured/unmeasured
  // contract (lib/measured-contract.ts) to derive an honest 'unknown' verdict
  // when most of the design weight is unmeasured — additive to `composite`/
  // `grade` above (kept as-is, at their original 1-decimal rounding, so no
  // existing consumer's numeric output changes), not a replacement for them.
  const combined = combineComponents(
    Object.entries(components).map(([key, c]) => ({
      key,
      weight: c.weight,
      score: c.available ? c.score : null,
      unmeasuredReason: c.unmeasuredReason,
      details: c.breakdown,
    })),
    DEFAULT_STATUS_THRESHOLDS
  );

  const result: ValidatorScorecard = {
    address,
    xdcAddress: toXdcAddress(address),
    status: info.status,
    owner: info.owner,
    ownerXdc: info.owner ? toXdcAddress(info.owner) : undefined,
    stake: info.stake,
    rank: stakeRank(data, address),
    composite: Math.round(composite * 10) / 10,
    grade: scoreGrade(composite),
    scoreHealth: combined.status,
    monitored: infrastructure.available || security.available,
    components,
    generatedAt: new Date().toISOString(),
  };

  scorecardCache.set(cacheKey, { data: result, ts: Date.now() });
  return result;
}

export async function getValidatorHistory(
  addressInput: string,
  days = 30
): Promise<ScorecardHistoryPoint[] | null> {
  const address = normalizeValidatorAddress(addressInput);
  if (!address) return null;

  const safeDays = Math.min(Math.max(Math.floor(days) || 30, 1), 365);

  const perfRows = await queryAll<{
    bucket: string;
    epoch: number | null;
    overall_score: number | null;
    uptime: number | null;
    vote_pct: number | null;
    qc_pct: number | null;
  }>(
    `SELECT
       date_trunc('day', calculated_at)::date::text AS bucket,
       MAX(epoch_number)::int AS epoch,
       AVG(overall_score) AS overall_score,
       AVG(uptime_percent) AS uptime,
       AVG(vote_participation_percent) AS vote_pct,
       AVG(qc_contribution_percent) AS qc_pct
     FROM skynet.validator_performance
     WHERE LOWER(address) = $1 AND calculated_at > NOW() - ($2 || ' days')::interval
     GROUP BY 1
     ORDER BY 1 ASC`,
    [address, String(safeDays)]
  );

  const stakeRows = await queryAll<{ bucket: string; stake: string | null }>(
    `SELECT
       date_trunc('day', collected_at)::date::text AS bucket,
       AVG(stake_xdc)::text AS stake
     FROM skynet.masternode_snapshots
     WHERE chain_id = 50 AND LOWER(address) = $1 AND collected_at > NOW() - ($2 || ' days')::interval
     GROUP BY 1
     ORDER BY 1 ASC`,
    [address, String(safeDays)]
  );

  const stakeByDay = new Map(stakeRows.map((r) => [r.bucket, r.stake === null ? null : Number(r.stake)]));

  return perfRows.map((r) => ({
    date: r.bucket,
    epoch: r.epoch,
    overallScore: r.overall_score === null ? null : Math.round(Number(r.overall_score) * 100) / 100,
    uptimePercent: r.uptime === null ? null : Math.round(Number(r.uptime) * 100) / 100,
    voteParticipationPercent: r.vote_pct === null ? null : Math.round(Number(r.vote_pct) * 100) / 100,
    qcContributionPercent: r.qc_pct === null ? null : Math.round(Number(r.qc_pct) * 100) / 100,
    stakeXdc: stakeByDay.get(r.bucket) ?? null,
  }));
}
