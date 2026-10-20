'use client';

import { useState, useEffect, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import DashboardLayout from '@/components/DashboardLayout';
import {
  Pickaxe,
  Copy,
  ArrowLeft,
  Users,
  Coins,
  Activity,
  ExternalLink,
  PieChart,
  Clock,
  Link2,
  Terminal,
  Layers,
  Globe,
  CheckCircle2,
  AlertTriangle,
  Download,
  Landmark,
  ShieldAlert,
  BadgeCheck,
  History,
  UserRound,
  ArrowLeftRight,
  Award
} from 'lucide-react';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import SigningGridPanel from '@/components/SigningGrid';
import { fetchWithAdminAuth, setAdminToken, MissingAdminTokenError } from '@/lib/admin-token';

interface NodeHealth {
  id: string;
  name: string;
  host: string;
  role: string;
  status: 'healthy' | 'degraded' | 'offline';
  lastSeen: string;
  node_type?: string;
  client_type?: string;
  os_info?: {
    type?: string;
    release?: string;
    arch?: string;
    kernel?: string;
  };
  metrics: {
    blockHeight: string;
    syncPercent: number;
    peerCount: number;
    cpuPercent: number;
    memoryPercent: number;
    diskPercent: number;
    diskUsedGb: number;
    diskTotalGb: number;
    txPoolPending: number;
    txPoolQueued: number;
    gasPrice: string;
    rpcLatencyMs: number;
    isSyncing: boolean;
    clientVersion: string;
  };
  incidents: Array<{ type: string; severity: string; title: string; detected_at: string; status: string }>;
}

interface Voter {
  address: string;
  xdcAddress: string;
  stake: string;
}

interface MasternodeDetail {
  address: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized';
  owner?: string;
  ownerXdc?: string;
  stake?: string;
  voterCount?: number;
  ethstatsName?: string;
  voters: Voter[];
  emptyBlocks?: { h24: EmptyBlockStat; d7: EmptyBlockStat } | null;
}

// Per-proposer empty-block counter (#1176)
interface EmptyBlockStat {
  empty: number;
  total: number;
  ratio: number;
}

function EmptyBlocksSection({ stats }: { stats: MasternodeDetail['emptyBlocks'] }) {
  if (!stats) return null;
  const fmt = (s: EmptyBlockStat) =>
    `${s.empty.toLocaleString()} of ${s.total.toLocaleString()} (${(s.ratio * 100).toFixed(1)}%)`;
  return (
    <div className="card-xdc">
      <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Empty Blocks Proposed</h2>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
        <div>
          <dt className="text-[var(--text-secondary)]">Last 24h</dt>
          <dd className="font-mono-nums text-[var(--text-primary)]">{fmt(stats.h24)}</dd>
        </div>
        <div>
          <dt className="text-[var(--text-secondary)]">Last 7d</dt>
          <dd className="font-mono-nums text-[var(--text-primary)]">{fmt(stats.d7)}</dd>
        </div>
      </dl>
    </div>
  );
}

// Ownership claim by signed message (#1157)
function ClaimSection({ address }: { address: string }) {
  const [claimed, setClaimed] = useState<boolean | null>(null);
  const [challenge, setChallenge] = useState<{ nonce: string; message: string } | null>(null);
  const [signature, setSignature] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/v1/masternodes/${address}/claim`)
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && json.success) setClaimed(json.data.claimed);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  const call = async (method: 'POST' | 'PUT', body?: unknown) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetchWithAdminAuth(`/api/v1/masternodes/${address}/claim`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Request failed');
      return json.data;
    } catch (err: any) {
      setMsg(err instanceof MissingAdminTokenError ? 'Set your admin token first (see Operator Identity).' : err.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card-xdc">
      <h2 className="text-base font-medium text-[var(--text-primary)] mb-2">Ownership Claim</h2>
      {claimed ? (
        <p className="text-sm text-[var(--success)]">Verified: key control proven by signed message.</p>
      ) : (
        <div className="space-y-3 text-sm">
          <p className="text-[var(--text-secondary)]">
            Prove control of the owner or coinbase key. Request a challenge, sign it with personal_sign, and paste the signature.
          </p>
          {!challenge ? (
            <button
              onClick={async () => {
                const d = await call('POST');
                if (d) setChallenge({ nonce: d.nonce, message: d.message });
              }}
              disabled={busy}
              className="px-4 py-2 text-sm bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 disabled:opacity-50"
            >
              Request challenge
            </button>
          ) : (
            <>
              <pre className="bg-[var(--bg-hover)] rounded-xl p-3 text-xs font-mono whitespace-pre-wrap break-all">{challenge.message}</pre>
              <input
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
                placeholder="0x signature (65 bytes)"
                aria-label="Signature"
                className="w-full bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
              />
              <button
                onClick={async () => {
                  const d = await call('PUT', { nonce: challenge.nonce, signature });
                  if (d) setClaimed(true);
                }}
                disabled={busy || !signature.trim()}
                className="px-4 py-2 text-sm bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 disabled:opacity-50"
              >
                Verify
              </button>
            </>
          )}
          {msg && <div className="text-xs text-[var(--critical)]">{msg}</div>}
        </div>
      )}
    </div>
  );
}

// Operator Reward Ledger (Epic #477)
interface RewardRow {
  epoch: number;
  checkpointBlock: number;
  rewardWei: string;
  rewardXdc: string;
  rewardUsd: string | null;
  source: 'chain' | 'estimated';
  recordedAt?: string;
}

interface RewardsData {
  rewards: RewardRow[];
  totals: {
    totalRewardXdc: string;
    totalRewardUsd: string | null;
    epochCount: number;
    firstEpoch: number | null;
    lastEpoch: number | null;
  };
  chainAvailable: boolean;
  persisted: boolean;
  usdAvailable: boolean;
  exportCsv: string;
  exportPdf: string;
}

// Reward efficiency score (Issue #738) — realized vs theoretical + miss-cost attribution
interface EfficiencyData {
  efficiencyPct: number | null;
  evaluatedEpochs: number;
  realizedXdc: string;
  theoreticalXdc: string;
  loss: {
    missedSignaturesXdc: string;
    downtimeXdc: string;
    missedSignatureEpochs: number;
    downtimeEpochs: number;
  };
}

function RewardsSection({ address }: { address: string }) {
  const [data, setData] = useState<RewardsData | null>(null);
  const [efficiency, setEfficiency] = useState<EfficiencyData | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`/api/v1/masternodes/${address}/rewards?limit=10`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        if (json.success) setData(json.data);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    // Efficiency score loads independently — a failure here must not blank
    // the ledger section.
    fetch(`/api/v1/masternodes/${address}/rewards/efficiency?live=0`)
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && json.success) setEfficiency(json.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--success)]/10 flex items-center justify-center text-[var(--success)]">
            <Landmark className={ICON_CARD} />
          </div>
          <div>
            <h2 className="text-base font-medium text-[var(--text-primary)]">Reward Ledger</h2>
            <p className="text-xs text-[var(--text-secondary)]">Per-epoch rewards from chain data (tax export ready)</p>
          </div>
        </div>
        {data && (
          <div className="flex items-center gap-2">
            <a
              href={data.exportCsv}
              className="flex items-center gap-2 px-3 py-1.5 text-sm bg-[var(--success)]/10 text-[var(--success)] rounded-xl hover:bg-[var(--success)]/20 transition-colors"
            >
              <Download className="w-4 h-4" />
              Export CSV
            </a>
            <a
              href={data.exportPdf}
              className="flex items-center gap-2 px-3 py-1.5 text-sm bg-[var(--success)]/10 text-[var(--success)] rounded-xl hover:bg-[var(--success)]/20 transition-colors"
            >
              <Download className="w-4 h-4" />
              Export PDF
            </a>
          </div>
        )}
      </div>

      {loading ? (
        <div className="text-center py-8 text-[var(--text-secondary)]">Loading reward ledger...</div>
      ) : failed || !data ? (
        <div className="text-center py-8 text-[var(--text-secondary)]">Reward ledger unavailable</div>
      ) : (
        <>
          {/* Degradation banners */}
          {(!data.chainAvailable || !data.persisted) && (
            <div className="mb-4 px-3 py-2 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/20 text-xs text-[var(--warning)]">
              {!data.chainAvailable && 'Chain RPC unavailable — showing last recorded ledger data. '}
              {!data.persisted && 'Reward ledger storage not migrated yet — showing live chain data only.'}
            </div>
          )}

          {/* Totals */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <div className="bg-[var(--bg-hover)] rounded-xl p-3">
              <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Total Earned</div>
              <div className="text-base font-medium font-mono-nums text-[var(--success)]">{data.totals.totalRewardXdc} XDC</div>
            </div>
            <div className="bg-[var(--bg-hover)] rounded-xl p-3">
              <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">USD Value</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {data.usdAvailable && data.totals.totalRewardUsd != null ? `$${data.totals.totalRewardUsd}` : '—'}
              </div>
            </div>
            <div className="bg-[var(--bg-hover)] rounded-xl p-3">
              <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Epochs Recorded</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">{data.totals.epochCount}</div>
            </div>
            <div className="bg-[var(--bg-hover)] rounded-xl p-3">
              <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Epoch Range</div>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {data.totals.firstEpoch != null ? `${data.totals.firstEpoch} – ${data.totals.lastEpoch}` : '—'}
              </div>
            </div>
          </div>

          {/* Reward efficiency score (Issue #738) */}
          {efficiency && efficiency.evaluatedEpochs > 0 && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Efficiency</div>
                <div
                  className={`text-base font-medium font-mono-nums ${
                    efficiency.efficiencyPct == null
                      ? 'text-[var(--text-primary)]'
                      : efficiency.efficiencyPct >= 95
                        ? 'text-[var(--success)]'
                        : efficiency.efficiencyPct >= 75
                          ? 'text-[var(--warning)]'
                          : 'text-[var(--critical)]'
                  }`}
                >
                  {efficiency.efficiencyPct != null ? `${efficiency.efficiencyPct.toFixed(2)}%` : '—'}
                </div>
                <div className="text-xs text-[var(--text-secondary)] mt-0.5">
                  {efficiency.evaluatedEpochs} epochs scored
                </div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Realized / Theoretical</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                  {efficiency.realizedXdc} / {efficiency.theoreticalXdc}
                </div>
                <div className="text-xs text-[var(--text-secondary)] mt-0.5">XDC</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Missed-Signature Cost</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                  {efficiency.loss.missedSignaturesXdc} XDC
                </div>
                <div className="text-xs text-[var(--text-secondary)] mt-0.5">
                  {efficiency.loss.missedSignatureEpochs} partial epochs
                </div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Downtime Cost</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                  {efficiency.loss.downtimeXdc} XDC
                </div>
                <div className="text-xs text-[var(--text-secondary)] mt-0.5">
                  {efficiency.loss.downtimeEpochs} zero-reward epochs
                </div>
              </div>
            </div>
          )}

          {/* Recent epochs table */}
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-[var(--border-input)]">
                  <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Epoch</th>
                  <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Checkpoint Block</th>
                  <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Reward (XDC)</th>
                  {data.usdAvailable && (
                    <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">USD</th>
                  )}
                  <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.rewards.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-[var(--text-secondary)]">
                      No rewards recorded yet
                    </td>
                  </tr>
                ) : (
                  data.rewards.map((row) => (
                    <tr key={row.epoch} className="hover:bg-[var(--bg-hover)]">
                      <td className="py-2 px-4 font-mono-nums">{row.epoch}</td>
                      <td className="py-2 px-4 font-mono-nums text-[var(--text-secondary)]">
                        {row.checkpointBlock.toLocaleString()}
                      </td>
                      <td className="py-2 px-4 text-right font-mono-nums text-[var(--success)]">{row.rewardXdc}</td>
                      {data.usdAvailable && (
                        <td className="py-2 px-4 text-right font-mono-nums text-[var(--text-secondary)]">
                          {row.rewardUsd != null ? `$${row.rewardUsd}` : '—'}
                        </td>
                      )}
                      <td className="py-2 px-4 text-right text-xs text-[var(--text-secondary)]">{row.source}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// Economic Health Layer (Issue #433) — reward forecasting, slashing risk,
// stake efficiency and missed-block cost in one card
interface EconomicHealthData {
  healthScore: number | null;
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | null;
  forecast: {
    perDayXdc: string;
    perDayUsd: string | null;
    perYearXdc: string;
    perYearUsd: string | null;
    annualizedYieldPct: number | null;
  } | null;
  slashingRisk: {
    score: number;
    level: 'low' | 'moderate' | 'high' | 'critical';
    reasons: string[];
  };
  stakeEfficiency: { score: number | null };
  missedBlockCost: {
    totalCostXdc: string;
    totalCostUsd: string | null;
    downtimeEpochs: number;
    missedSignatureEpochs: number;
    costPerDowntimeEpochXdc: string | null;
  };
  usdAvailable: boolean;
}

const RISK_LEVEL_COLOR: Record<string, string> = {
  low: 'var(--success)',
  moderate: 'var(--warning)',
  high: 'var(--critical)',
  critical: 'var(--critical)',
};

function EconomicHealthSection({ address }: { address: string }) {
  const [data, setData] = useState<EconomicHealthData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // live=0: score the recorded ledger — the RewardsSection above already
    // triggers the chain sync, no need to pay it twice per page load.
    fetch(`/api/v1/masternodes/${address}/economic-health?live=0`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        if (json.success) setData(json.data);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [address]);

  // Nothing to show without any reward history — stay out of the way.
  if (failed || !data || data.healthScore == null) return null;

  const riskColor = RISK_LEVEL_COLOR[data.slashingRisk.level] ?? 'var(--text-secondary)';

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)]">
          <Activity className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Economic Health</h2>
          <p className="text-xs text-[var(--text-secondary)]">Reward forecast, slashing risk and missed-block cost</p>
        </div>
        {data.grade && (
          <span className="ml-auto px-3 py-1 rounded-xl text-sm font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]">
            Grade {data.grade} · {data.healthScore?.toFixed(0)}/100
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Reward forecast */}
        <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
          <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Forecast</div>
          {data.forecast ? (
            <>
              <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                {data.forecast.perDayXdc} XDC/day
              </div>
              <div className="text-xs text-[var(--text-secondary)] mt-1">
                {data.forecast.perYearXdc} XDC/yr
                {data.usdAvailable && data.forecast.perYearUsd != null && ` ($${data.forecast.perYearUsd})`}
              </div>
              {data.forecast.annualizedYieldPct != null && (
                <div className="text-xs text-[var(--success)] mt-1">
                  ~{data.forecast.annualizedYieldPct.toFixed(2)}% APY on stake
                </div>
              )}
            </>
          ) : (
            <div className="text-sm text-[var(--text-secondary)]">No reward history</div>
          )}
        </div>

        {/* Slashing risk */}
        <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
          <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Slashing Risk</div>
          <div className="text-base font-medium font-mono-nums" style={{ color: riskColor }}>
            {data.slashingRisk.level.toUpperCase()} · {data.slashingRisk.score}/100
          </div>
          {data.slashingRisk.reasons.length > 0 && (
            <div className="text-xs text-[var(--text-secondary)] mt-1">
              {data.slashingRisk.reasons[0]}
            </div>
          )}
        </div>

        {/* Stake efficiency */}
        <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
          <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Stake Efficiency</div>
          <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
            {data.stakeEfficiency.score != null ? `${data.stakeEfficiency.score.toFixed(0)}/100` : '—'}
          </div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">realized vs theoretical + yield</div>
        </div>

        {/* Missed-block cost */}
        <div className="p-4 rounded-xl bg-[var(--bg-hover)]">
          <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Missed-Block Cost</div>
          <div className="text-base font-medium font-mono-nums text-[var(--warning)]">
            {data.missedBlockCost.totalCostXdc} XDC
          </div>
          <div className="text-xs text-[var(--text-secondary)] mt-1">
            {data.missedBlockCost.downtimeEpochs} downtime · {data.missedBlockCost.missedSignatureEpochs} partial epochs
          </div>
          {data.missedBlockCost.costPerDowntimeEpochXdc != null && (
            <div className="text-xs text-[var(--text-secondary)] mt-1">
              ~{data.missedBlockCost.costPerDowntimeEpochXdc} XDC per missed epoch
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// Equivocation evidence (Issue #736) — duplicate-signing records for this masternode
interface EquivocationEvent {
  masternode: string;
  xdcAddress: string;
  blockNumber: number;
  roundNumber: number | null;
  blockHashA: string;
  blockHashB: string;
  detectedAt?: string;
}

function EquivocationSection({ address }: { address: string }) {
  const [events, setEvents] = useState<EquivocationEvent[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    // scan=0: detection runs via the equivocations endpoint itself; the
    // detail page only reads recorded evidence.
    fetch(`/api/v1/masternodes/equivocations?address=${address}&limit=10&scan=0`)
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && json.success) setEvents(json.data.events);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  // Render only when there is evidence — duplicate-signing is exceptional.
  if (!events || events.length === 0) return null;

  return (
    <div className="card-xdc border border-[var(--critical)]/30 bg-gradient-to-r from-[var(--critical)]/5 to-transparent">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--critical)]/10 flex items-center justify-center text-[var(--critical)]">
          <ShieldAlert className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--critical)]">Equivocation Detected</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            This masternode signed two different blocks at the same height — an XDPoS safety violation
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-input)]">
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Block</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Round</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Hash A</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Hash B</th>
              <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Detected</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {events.map((ev) => (
              <tr key={`${ev.blockNumber}-${ev.blockHashA}`} className="hover:bg-[var(--bg-hover)]">
                <td className="py-2 px-4 font-mono-nums">{ev.blockNumber.toLocaleString()}</td>
                <td className="py-2 px-4 font-mono-nums text-[var(--text-secondary)]">
                  {ev.roundNumber ?? '—'}
                </td>
                <td className="py-2 px-4 font-mono text-xs text-[var(--critical)]">
                  {truncateAddress(ev.blockHashA, 10, 8)}
                </td>
                <td className="py-2 px-4 font-mono text-xs text-[var(--critical)]">
                  {truncateAddress(ev.blockHashB, 10, 8)}
                </td>
                <td className="py-2 px-4 text-right text-xs text-[var(--text-secondary)]">
                  {ev.detectedAt ? new Date(ev.detectedAt).toLocaleString() : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Tx-ordering fairness + proposer censorship evidence (Issue #739) —
// ordering deviations, self-insertions and skipped pending txs attributed
// to this masternode as block proposer
interface CensorshipEvent {
  masternode: string;
  blockNumber: number;
  eventType: 'ordering_deviation' | 'self_insertion' | 'censorship';
  txHash: string | null;
  severity: 'critical' | 'warning';
  detectedAt?: string;
}

const CENSORSHIP_TYPE_LABELS: Record<CensorshipEvent['eventType'], string> = {
  ordering_deviation: 'Ordering deviation',
  self_insertion: 'Self-insertion',
  censorship: 'Censorship',
};

function CensorshipSection({ address }: { address: string }) {
  const [events, setEvents] = useState<CensorshipEvent[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    // scan=0: detection runs via the censorship endpoint itself; the
    // detail page only reads recorded evidence.
    fetch(`/api/v1/masternodes/censorship?address=${address}&limit=10&scan=0`)
      .then((res) => res.json())
      .then((json) => {
        if (!cancelled && json.success) setEvents(json.data.events);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  // Render only when there is evidence — fairness findings are exceptional.
  if (!events || events.length === 0) return null;

  return (
    <div className="card-xdc border border-[var(--critical)]/30 bg-gradient-to-r from-[var(--critical)]/5 to-transparent">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--critical)]/10 flex items-center justify-center text-[var(--critical)]">
          <AlertTriangle className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--critical)]">Tx-Ordering Fairness Findings</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Ordering deviations, self-inserted transactions and skipped pending txs recorded for this proposer
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-input)]">
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Block</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Type</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Severity</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Tx</th>
              <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Detected</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {events.map((ev) => (
              <tr key={`${ev.blockNumber}-${ev.eventType}-${ev.txHash ?? 'block'}`} className="hover:bg-[var(--bg-hover)]">
                <td className="py-2 px-4 font-mono-nums">{ev.blockNumber.toLocaleString()}</td>
                <td className="py-2 px-4 text-xs text-[var(--text-primary)]">
                  {CENSORSHIP_TYPE_LABELS[ev.eventType] ?? ev.eventType}
                </td>
                <td className={`py-2 px-4 text-xs ${ev.severity === 'critical' ? 'text-[var(--critical)]' : 'text-[var(--warning)]'}`}>
                  {ev.severity}
                </td>
                <td className="py-2 px-4 font-mono text-xs text-[var(--text-secondary)]">
                  {ev.txHash ? truncateAddress(ev.txHash, 10, 8) : '—'}
                </td>
                <td className="py-2 px-4 text-right text-xs text-[var(--text-secondary)]">
                  {ev.detectedAt ? new Date(ev.detectedAt).toLocaleString() : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Failover-pair monitoring (Issue #737) — failover history with time-to-recover
// and concurrent-signing overlaps for this masternode's primary/standby pair
interface FailoverEvent {
  eventType: 'failover' | 'concurrent_signing';
  fromNode: string | null;
  toNode: string | null;
  ttrSeconds: number | null;
  detectedAt?: string;
}

interface FailoverSummary {
  failoversTotal: number;
  concurrentSigningTotal: number;
  avgTtrSeconds: number | null;
  lastFailoverAt: string | null;
}

function formatTtr(seconds: number | null): string {
  if (seconds == null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function FailoverSection({ address }: { address: string }) {
  const [events, setEvents] = useState<FailoverEvent[] | null>(null);
  const [summary, setSummary] = useState<FailoverSummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    // scan=0: detection runs via the failover endpoints themselves; the
    // detail page only reads recorded history.
    fetch(`/api/v1/masternodes/failover-events?address=${address}&limit=10&scan=0`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled || !json.success) return;
        setEvents(json.data.events);
        setSummary(json.data.summary);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  // Render only when failover history exists — pairs are opt-in.
  if (!events || events.length === 0 || !summary) return null;

  return (
    <div className="card-xdc border border-[var(--accent-blue)]/20 bg-gradient-to-r from-[var(--accent-blue)]/5 to-transparent">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue)]/10 flex items-center justify-center text-[var(--accent-blue)]">
          <ArrowLeftRight className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Failover Pair</h2>
          <p className="text-xs text-[var(--text-secondary)]">
            {summary.failoversTotal} failover{summary.failoversTotal === 1 ? '' : 's'} recorded
            {summary.avgTtrSeconds != null && ` · avg time-to-recover ${formatTtr(summary.avgTtrSeconds)}`}
            {summary.concurrentSigningTotal > 0 && (
              <span className="text-[var(--critical)]">
                {` · ${summary.concurrentSigningTotal} concurrent-signing overlap${summary.concurrentSigningTotal === 1 ? '' : 's'}`}
              </span>
            )}
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-[var(--border-input)]">
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Event</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">From</th>
              <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">To</th>
              <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Time-to-Recover</th>
              <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Detected</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {events.map((ev, i) => (
              <tr key={`${ev.detectedAt}-${i}`} className="hover:bg-[var(--bg-hover)]">
                <td className={`py-2 px-4 text-xs font-medium ${ev.eventType === 'concurrent_signing' ? 'text-[var(--critical)]' : 'text-[var(--text-primary)]'}`}>
                  {ev.eventType === 'concurrent_signing' ? 'Concurrent signing' : 'Failover'}
                </td>
                <td className="py-2 px-4 font-mono text-xs text-[var(--text-secondary)]">{ev.fromNode ?? '—'}</td>
                <td className="py-2 px-4 font-mono text-xs text-[var(--text-secondary)]">{ev.toNode ?? '—'}</td>
                <td className="py-2 px-4 text-right font-mono-nums text-[var(--text-secondary)]">
                  {ev.eventType === 'failover' ? formatTtr(ev.ttrSeconds) : '—'}
                </td>
                <td className="py-2 px-4 text-right text-xs text-[var(--text-secondary)]">
                  {ev.detectedAt ? new Date(ev.detectedAt).toLocaleString() : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}


interface Identity {
  moniker: string;
  avatarUrl: string | null;
  website: string | null;
  contact: string | null;
  verified: boolean;
}

function IdentitySection({ address }: { address: string }) {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [persisted, setPersisted] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [moniker, setMoniker] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [website, setWebsite] = useState('');
  const [contact, setContact] = useState('');
  const [token, setToken] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/v1/masternodes/${address}/identity`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled || !json.success) return;
        setIdentity(json.data.identity);
        setPersisted(json.data.persisted);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [address]);

  const openForm = () => {
    setMoniker(identity?.moniker ?? '');
    setAvatarUrl(identity?.avatarUrl ?? '');
    setWebsite(identity?.website ?? '');
    setContact(identity?.contact ?? '');
    setFormError(null);
    setShowForm(true);
  };

  const submit = async () => {
    setSaving(true);
    setFormError(null);
    try {
      if (token) setAdminToken(token);
      const res = await fetchWithAdminAuth(`/api/v1/masternodes/${address}/identity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          moniker,
          avatarUrl: avatarUrl || null,
          website: website || null,
          contact: contact || null,
        }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Registration failed');
      setIdentity(json.data.identity);
      setShowForm(false);
    } catch (err: any) {
      setFormError(
        err instanceof MissingAdminTokenError
          ? 'Enter your admin token below to register.'
          : err.message,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card-xdc">
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[var(--purple)]/10 flex items-center justify-center text-[var(--purple)]">
            <UserRound className={ICON_CARD} />
          </div>
          <div>
            <h2 className="text-base font-medium text-[var(--text-primary)]">Operator Identity</h2>
            <p className="text-xs text-[var(--text-secondary)]">Self-registered operator metadata (Issue #698)</p>
          </div>
        </div>
        {!showForm && persisted && (
          <button
            onClick={openForm}
            className="px-3 py-1.5 text-sm bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors"
          >
            {identity ? 'Edit Identity' : 'Register Identity'}
          </button>
        )}
      </div>

      {!persisted && (
        <div className="mb-4 px-3 py-2 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/20 text-xs text-[var(--warning)]">
          Identity registry storage not migrated yet (migration 150) — registration unavailable.
        </div>
      )}

      {identity && !showForm ? (
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          {identity.avatarUrl ? (
            <img
              src={identity.avatarUrl}
              alt={identity.moniker}
              width={56}
              height={56}
              className="w-14 h-14 rounded-xl object-cover"
            />
          ) : (
            <div className="w-14 h-14 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)] text-2xl font-medium">
              {identity.moniker.charAt(0).toUpperCase()}
            </div>
          )}
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <span className="text-base font-medium text-[var(--text-primary)]">{identity.moniker}</span>
              {identity.verified && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20">
                  <BadgeCheck className="w-3 h-3" />
                  Verified
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-4 mt-1 text-sm text-[var(--text-secondary)]">
              {identity.website && (
                <a
                  href={identity.website}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[var(--accent-blue)] hover:underline"
                >
                  <Globe className="w-3.5 h-3.5" />
                  {identity.website.replace(/^https?:\/\//, '')}
                </a>
              )}
              {identity.contact && (
                <span className="inline-flex items-center gap-1">
                  Contact: {identity.contact}
                  {identity.verified && <BadgeCheck className="w-3.5 h-3.5 text-[var(--success)]" />}
                </span>
              )}
            </div>
          </div>
        </div>
      ) : !showForm ? (
        <div className="text-sm text-[var(--text-secondary)]">
          No identity registered for this masternode. Operators can register a moniker, avatar,
          website and contact to build voter trust.
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <input
              value={moniker}
              onChange={(e) => setMoniker(e.target.value)}
              placeholder="Moniker (required)"
              maxLength={64}
              className="bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
            />
            <input
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              placeholder="Contact (email, Telegram, …)"
              maxLength={255}
              className="bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
            />
            <input
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="Website (https://…)"
              maxLength={255}
              className="bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
            />
            <input
              value={avatarUrl}
              onChange={(e) => setAvatarUrl(e.target.value)}
              placeholder="Avatar URL (https://…)"
              maxLength={255}
              className="bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
            />
          </div>
          <input
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Admin token (required to save)"
            type="password"
            className="w-full bg-[var(--bg-hover)] rounded-xl p-3 text-sm text-[var(--text-primary)] outline-none border border-[var(--border-input)] focus:border-[var(--accent-blue)]"
          />
          {formError && <div className="text-xs text-[var(--critical)]">{formError}</div>}
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={saving || !moniker.trim()}
              className="px-4 py-2 text-sm bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Identity'}
            </button>
            <button
              onClick={() => setShowForm(false)}
              className="px-4 py-2 text-sm bg-[var(--bg-hover)] text-[var(--text-secondary)] rounded-xl hover:text-[var(--text-primary)] transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Voter/delegation breakdown + stake-change history (Issue #698)
interface DelegationBreakdown {
  totalStake: number;
  selfStake: number;
  delegatedStake: number;
  selfStakePercent: number;
  delegatedStakePercent: number;
  voterCount: number;
  delegatedVoterCount: number;
  selfIsVoter: boolean;
}

interface StakeHistoryPoint {
  epoch: number;
  totalStakeXdc: string;
  selfStakeXdc: string;
  delegatedStakeXdc: string;
  voterCount: number;
  changeXdc: number | null;
}

interface DelegationsData {
  breakdown: DelegationBreakdown;
  history: StakeHistoryPoint[];
  persisted: boolean;
}

function DelegationSection({ address }: { address: string }) {
  const [data, setData] = useState<DelegationsData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/v1/masternodes/${address}/delegations`)
      .then((res) => res.json())
      .then((json) => {
        if (cancelled) return;
        if (json.success) setData(json.data);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [address]);

  if (failed) return null;
  if (!data) {
    return (
      <div className="card-xdc">
        <div className="text-center py-8 text-[var(--text-secondary)]">Loading delegation breakdown...</div>
      </div>
    );
  }

  const { breakdown, history } = data;
  const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 0 });

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
          <History className={ICON_CARD} />
        </div>
        <div>
          <h2 className="text-base font-medium text-[var(--text-primary)]">Delegation Breakdown</h2>
          <p className="text-xs text-[var(--text-secondary)]">Self vs delegated stake and per-epoch stake-change history</p>
        </div>
      </div>

      {/* Self vs delegated bar */}
      <div className="mb-4">
        <div className="flex h-3 rounded-full overflow-hidden bg-[var(--bg-hover)]">
          <div
            className="bg-[var(--accent-blue)]"
            style={{ width: `${Math.min(breakdown.selfStakePercent, 100)}%` }}
            title={`Self stake ${breakdown.selfStakePercent.toFixed(1)}%`}
          />
          <div
            className="bg-[var(--success)]"
            style={{ width: `${Math.min(breakdown.delegatedStakePercent, 100)}%` }}
            title={`Delegated stake ${breakdown.delegatedStakePercent.toFixed(1)}%`}
          />
        </div>
        <div className="flex flex-wrap gap-4 mt-2 text-xs text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[var(--accent-blue)]" />
            Self {fmt(breakdown.selfStake)} XDC ({breakdown.selfStakePercent.toFixed(1)}%)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-[var(--success)]" />
            Delegated {fmt(breakdown.delegatedStake)} XDC ({breakdown.delegatedStakePercent.toFixed(1)}%)
          </span>
          <span>{breakdown.delegatedVoterCount} delegators</span>
        </div>
      </div>

      {/* Stake-change history */}
      {!data.persisted ? (
        <div className="px-3 py-2 rounded-xl bg-[var(--warning)]/10 border border-[var(--warning)]/20 text-xs text-[var(--warning)]">
          Stake history storage not migrated yet (migration 150) — history accrues once applied.
        </div>
      ) : history.length === 0 ? (
        <div className="text-sm text-[var(--text-secondary)]">No stake history recorded yet.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-[var(--border-input)]">
                <th className="text-left py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Epoch</th>
                <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Total (XDC)</th>
                <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Self (XDC)</th>
                <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Delegated (XDC)</th>
                <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Voters</th>
                <th className="text-right py-2 px-4 text-xs font-medium text-[var(--text-secondary)]">Change</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {history.map((point) => (
                <tr key={point.epoch} className="hover:bg-[var(--bg-hover)]">
                  <td className="py-2 px-4 font-mono-nums">{point.epoch}</td>
                  <td className="py-2 px-4 text-right font-mono-nums">{parseXdc(point.totalStakeXdc)}</td>
                  <td className="py-2 px-4 text-right font-mono-nums text-[var(--accent-blue)]">{parseXdc(point.selfStakeXdc)}</td>
                  <td className="py-2 px-4 text-right font-mono-nums text-[var(--success)]">{parseXdc(point.delegatedStakeXdc)}</td>
                  <td className="py-2 px-4 text-right font-mono-nums text-[var(--text-secondary)]">{point.voterCount}</td>
                  <td className={`py-2 px-4 text-right font-mono-nums ${
                    point.changeXdc == null ? 'text-[var(--text-secondary)]' :
                    point.changeXdc > 0 ? 'text-[var(--success)]' :
                    point.changeXdc < 0 ? 'text-[var(--critical)]' : 'text-[var(--text-secondary)]'
                  }`}>
                    {point.changeXdc == null
                      ? '—'
                      : `${point.changeXdc > 0 ? '+' : ''}${fmt(point.changeXdc)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function StatusBadge({ status }: { status: 'active' | 'standby' | 'penalized' }) {
  const styles = {
    active: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
    standby: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
    penalized: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
  };
  
  const pulses = {
    active: 'animate-pulse bg-[var(--success)]',
    standby: 'bg-[var(--warning)]',
    penalized: 'bg-[var(--critical)]',
  };
  
  return (
    <div className="flex items-center gap-2">
      <span className={`w-2.5 h-2.5 rounded-full ${pulses[status]}`} />
      <span className={`px-3 py-1 text-sm font-medium rounded-xl border ${styles[status]}`}>
        {status?.charAt(0).toUpperCase() + status.slice(1)}
      </span>
    </div>
  );
}

function CopyButton({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  
  return (
    <button
      onClick={handleCopy}
      className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
      title={copied ? 'Copied!' : `Copy ${label || 'address'}`}
    >
      <Copy className={`w-4 h-4 ${copied ? 'text-[var(--success)]' : 'text-[var(--text-secondary)]'}`} />
    </button>
  );
}

function truncateAddress(addr: string, start = 8, end = 6): string {
  if (!addr) return '';
  if (addr.length <= start + end + 3) return addr;
  return `${addr.slice(0, start)}...${addr.slice(-end)}`;
}

// Format a NUMERIC string from the API ("10000000.00") for display
function parseXdc(value: string): string {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : value;
}

// Node Type Badge
function NodeTypeBadge({ nodeType, confirmed = false }: { nodeType?: string; confirmed?: boolean }) {
  if (!nodeType) {
    // Show based on masternode status from contract
    return null;
  }

  const styles: Record<string, { bg: string; icon: React.ReactNode; label: string }> = {
    masternode: {
      bg: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
      icon: <Pickaxe className="w-3 h-3" />,
      label: confirmed ? '⛏ Masternode (Confirmed)' : '⛏ Masternode'
    },
    standby: {
      bg: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
      icon: <Clock className="w-3 h-3" />,
      label: '⏳ Standby'
    },
    fullnode: {
      bg: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
      icon: <Link2 className="w-3 h-3" />,
      label: '🔗 Full Node'
    },
  };

  const style = styles[nodeType.toLowerCase()] ?? styles.fullnode ?? { bg: '', icon: null, label: nodeType };

  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border ${style.bg}`}>
      {style.icon}
      {style.label}
    </span>
  );
}

// Client Type Badge
function ClientTypeBadge({ clientType }: { clientType?: string }) {
  if (!clientType || clientType.toLowerCase() === 'unknown') return null;

  // Normalize to display name
  const ct = clientType.toLowerCase();
  let displayName = clientType;
  if (ct === 'nethermind') displayName = 'Nethermind';
  else if (ct === 'erigon') displayName = 'Erigon';
  else if (ct === 'reth') displayName = 'Reth';
  else if (ct === 'gp5' || ct === 'geth-pr5') displayName = 'GP5';
  else if (ct === 'geth' || ct === 'xdc') displayName = 'Geth';

  const styles: Record<string, { bg: string; icon: React.ReactNode }> = {
    Nethermind: {
      bg: 'bg-[var(--purple)]/10 text-[var(--purple)] border-[var(--purple)]/20',
      icon: <Layers className="w-3 h-3" />
    },
    Erigon: {
      bg: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
      icon: <Layers className="w-3 h-3" />
    },
    Reth: {
      bg: 'bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20',
      icon: <Terminal className="w-3 h-3" />
    },
    GP5: {
      bg: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
      icon: <Globe className="w-3 h-3" />
    },
    Geth: {
      bg: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
      icon: <Globe className="w-3 h-3" />
    },
  };

  const style = styles[displayName] || { bg: 'bg-[var(--bg-hover)] text-[var(--text-secondary)] border-[var(--border-input)]', icon: <Terminal className="w-3 h-3" /> };

  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border ${style.bg}`}>
      {style.icon}
      {displayName}
    </span>
  );
}

// Voter Pie Chart Component
function VoterPieChart({ voters, totalStake }: { voters: Voter[]; totalStake: number }) {
  const topVoters = voters.slice(0, 10);
  const chartData = topVoters.map(v => ({
    ...v,
    percentage: totalStake > 0 ? (parseFloat(v.stake.replace(/,/g, '')) / totalStake) * 100 : 0,
  }));
  
  // Calculate cumulative for pie chart
  const colors = ['var(--accent-blue)', 'var(--success)', 'var(--warning)', 'var(--critical)', 'var(--purple)', 'var(--pink)', 'var(--cyan)', '#84CC16', '#F97316', '#6366F1'];
  
  let cumulativePercent = 0;
  const slices = chartData.map((v, i) => {
    const startAngle = (cumulativePercent / 100) * 2 * Math.PI - Math.PI / 2;
    cumulativePercent += v.percentage;
    const endAngle = (cumulativePercent / 100) * 2 * Math.PI - Math.PI / 2;
    
    const x1 = 100 + 80 * Math.cos(startAngle);
    const y1 = 100 + 80 * Math.sin(startAngle);
    const x2 = 100 + 80 * Math.cos(endAngle);
    const y2 = 100 + 80 * Math.sin(endAngle);
    
    const largeArc = v.percentage > 50 ? 1 : 0;
    
    return {
      path: `M 100 100 L ${x1} ${y1} A 80 80 0 ${largeArc} 1 ${x2} ${y2} Z`,
      color: colors[i % colors.length],
      data: v,
    };
  });
  
  return (
    <div className="flex flex-col items-center">
      <svg viewBox="0 0 200 200" className="w-48 h-48">
        {slices.map((slice, i) => (
          <g key={i}>
            <path
              d={slice.path}
              fill={slice.color}
              stroke="var(--bg-body)"
              strokeWidth="2"
            />
          </g>
        ))}
        {/* Center hole for donut effect */}
        <circle cx="100" cy="100" r="40" fill="var(--bg-body)" />
        <text x="100" y="95" textAnchor="middle" fill="var(--text-primary)" fontSize="12" fontWeight="bold">
          {voters.length}
        </text>
        <text x="100" y="110" textAnchor="middle" fill="var(--text-secondary)" fontSize="8">
          Voters
        </text>
      </svg>
      
      <div className="mt-4 space-y-2 w-full">
        {chartData.slice(0, 5).map((v, i) => (
          <div key={v.address} className="flex items-center justify-between text-sm">
            <div className="flex items-center gap-2">
              <div 
                className="w-3 h-3 rounded-xl" 
                style={{ backgroundColor: colors[i % colors.length] }}
              />
              <span className="font-mono text-xs">{truncateAddress(v.xdcAddress, 6, 4)}</span>
            </div>
            <span className="text-[var(--text-secondary)]">{v.percentage.toFixed(1)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function MasternodeDetailPage() {
  const params = useParams();
  const router = useRouter();
  const address = params.address as string;
  
  const [detail, setDetail] = useState<MasternodeDetail | null>(null);
  const [nodeHealth, setNodeHealth] = useState<NodeHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  
  const fetchDetail = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      
      const [mnRes, nodeRes] = await Promise.all([
        fetch(`/api/v1/masternodes/${address}`),
        fetch(`/api/v1/masternodes/${address}/node`),
      ]);
      
      const mnData = await mnRes.json();
      if (!mnData.success) {
        throw new Error(mnData.error || 'Failed to fetch masternode details');
      }
      setDetail(mnData.data);
      
      const nodeData = await nodeRes.json();
      if (nodeData.matched) {
        setNodeHealth(nodeData.node);
      }
    } catch (err: any) {
      console.error('Failed to fetch masternode detail:', err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [address]);
  
  useEffect(() => {
    fetchDetail();
    const interval = setInterval(fetchDetail, 10000);
    return () => clearInterval(interval);
  }, [fetchDetail]);
  
  const totalStake = detail?.stake 
    ? parseFloat(detail.stake.replace(/,/g, ''))
    : 0;
  
  const totalVoterStake = detail?.voters.reduce((sum, v) => 
    sum + parseFloat(v.stake.replace(/,/g, '')), 0
  ) || 0;
  
  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center h-[60vh]">
          <div className="text-center">
            <Pickaxe className={`${ICON_EMPTY} mx-auto mb-4 text-[var(--accent-blue)] animate-pulse`} />
            <p className="text-[var(--text-secondary)]">Loading masternode details...</p>
          </div>
        </div>
      </DashboardLayout>
    );
  }
  
  if (error || !detail) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center h-[60vh]">
          <div className="text-center">
            <p className="text-[var(--critical)] mb-4">{error || 'Masternode not found'}</p>
            <button
              onClick={() => router.push('/masternodes')}
              className="px-4 py-2 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors"
            >
              ← Back to Masternodes
            </button>
          </div>
        </div>
      </DashboardLayout>
    );
  }
  
  return (
    <DashboardLayout>
      <div className="space-y-8">
        {/* Back Button */}
        <button
          onClick={() => router.push('/masternodes')}
          className="flex items-center gap-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Masternodes</span>
        </button>
        
        {/* Header Card */}
        <div className="card-xdc">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
            <div className="flex items-center gap-4">
              <div className="w-16 h-16 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
                <Pickaxe className={ICON_EMPTY} />
              </div>
              <div>
                <div className="flex items-center gap-3">
                  <h1 className="text-base font-medium text-[var(--text-primary)]">Masternode</h1>
                  <StatusBadge status={detail.status} />
                </div>
                <p className="text-sm text-[var(--text-secondary)] mt-1">Validator on XDC Network</p>
              </div>
            </div>
            
            <div className="text-right">
              <div className="text-2xl font-medium font-mono-nums text-[var(--accent-blue)]">{detail.stake || '0'}</div>
              <div className="text-sm text-[var(--text-secondary)]">Total Stake (XDC)</div>
              <Link
                href={`/validator/${detail.address}/scorecard`}
                className="mt-3 inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--accent-blue)]/15 text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/25 transition-colors text-sm font-medium"
              >
                <Award className={ICON_CARD} />
                Public Scorecard
              </Link>
            </div>
          </div>
          
          <div className="mt-6 pt-6 border-t border-[var(--border-input)] grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* XDC Address */}
            <div>
              <div className="text-sm text-[var(--text-secondary)] mb-2">XDC Address</div>
              <div className="flex items-center gap-2 bg-[var(--bg-hover)] p-3 rounded-xl">
                <span className="font-mono text-sm flex-1 break-all">{detail.xdcAddress}</span>
                <CopyButton text={detail.xdcAddress} />
              </div>
            </div>
            
            {/* 0x Address */}
            <div>
              <div className="text-sm text-[var(--text-secondary)] mb-2">Ethereum Address (0x)</div>
              <div className="flex items-center gap-2 bg-[var(--bg-hover)] p-3 rounded-xl">
                <span className="font-mono text-sm flex-1 break-all">{detail.address}</span>
                <CopyButton text={detail.address} />
              </div>
            </div>
            
            {/* Owner */}
            {detail.owner && (
              <div className="md:col-span-2">
                <div className="text-sm text-[var(--text-secondary)] mb-2">Owner</div>
                <div className="flex items-center gap-2 bg-[var(--bg-hover)] p-3 rounded-xl">
                  <span className="font-mono text-sm flex-1">{toXdcAddress(detail.owner)}</span>
                  <CopyButton text={toXdcAddress(detail.owner)} label="owner address" />
                  <a
                    href={`https://explorer.xinfin.network/addr/${toXdcAddress(detail.owner)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                  >
                    <ExternalLink className="w-4 h-4 text-[var(--accent-blue)]" />
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
        
        {/* Operator Identity (Issue #698) — moniker/avatar/website/verified contact */}
        <IdentitySection address={detail.address} />

        <ClaimSection address={detail.address} />

        {/* Empty-block proposals (#1176) */}
        <EmptyBlocksSection stats={detail.emptyBlocks} />

        {/* Node Health Section — shows when coinbase matches a registered node */}
        {nodeHealth && (
          <div className="card-xdc border border-[var(--accent-blue)]/20 bg-gradient-to-r from-[var(--accent-blue)]/5 to-transparent">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${
                  nodeHealth.status === 'healthy' ? 'bg-[var(--success)]/10 text-[var(--success)]' :
                  nodeHealth.status === 'degraded' ? 'bg-[var(--warning)]/10 text-[var(--warning)]' :
                  'bg-[var(--critical)]/10 text-[var(--critical)]'
                }`}>
                  <Activity className={ICON_CARD} />
                </div>
                <div>
                  <h2 className="text-base font-medium text-[var(--text-primary)]">Monitored Node</h2>
                  <p className="text-xs text-[var(--text-secondary)]">
                    This masternode is running on <span className="text-[var(--accent-blue)] font-medium">{nodeHealth.name}</span> ({nodeHealth.host})
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium ${
                  nodeHealth.status === 'healthy' ? 'bg-[var(--success)]/10 text-[var(--success)]' :
                  nodeHealth.status === 'degraded' ? 'bg-[var(--warning)]/10 text-[var(--warning)]' :
                  'bg-[var(--critical)]/10 text-[var(--critical)]'
                }`}>
                  <span className={`w-2 h-2 rounded-full ${
                    nodeHealth.status === 'healthy' ? 'bg-[var(--success)] animate-pulse' :
                    nodeHealth.status === 'degraded' ? 'bg-[var(--warning)]' :
                    'bg-[var(--critical)]'
                  }`} />
                  {nodeHealth.status?.charAt(0).toUpperCase() + nodeHealth.status.slice(1)}
                </span>
                <button
                  onClick={() => router.push(`/nodes/${nodeHealth.id}`)}
                  className="px-3 py-1.5 text-sm bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors"
                >
                  War Room →
                </button>
              </div>
            </div>

            {/* Node Type and Client Type Badges */}
            <div className="flex flex-wrap gap-2 mb-4">
              <NodeTypeBadge 
                nodeType={nodeHealth.node_type} 
                confirmed={nodeHealth.node_type === 'masternode'} 
              />
              <ClientTypeBadge clientType={nodeHealth.client_type} />
            </div>

            {/* OS Info if available */}
            {nodeHealth.os_info && (
              <div className="text-xs text-[var(--text-secondary)] mb-4 flex items-center gap-2">
                <span className="font-medium">OS:</span>
                {nodeHealth.os_info.release} · {nodeHealth.os_info.arch}
                {nodeHealth.os_info.kernel && <span>· Kernel {nodeHealth.os_info.kernel}</span>}
              </div>
            )}

            {/* Metrics Grid */}
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Block Height</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                  {Number(nodeHealth.metrics.blockHeight).toLocaleString()}
                </div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Peers</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">{nodeHealth.metrics.peerCount}</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">CPU</div>
                <div className={`text-base font-medium font-mono-nums ${
                  nodeHealth.metrics.cpuPercent > 80 ? 'text-[var(--critical)]' : 
                  nodeHealth.metrics.cpuPercent > 60 ? 'text-[var(--warning)]' : 'text-[var(--success)]'
                }`}>{nodeHealth.metrics.cpuPercent?.toFixed(1) ?? '—'}%</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Memory</div>
                <div className={`text-base font-medium font-mono-nums ${
                  nodeHealth.metrics.memoryPercent > 85 ? 'text-[var(--critical)]' : 
                  nodeHealth.metrics.memoryPercent > 70 ? 'text-[var(--warning)]' : 'text-[var(--success)]'
                }`}>{nodeHealth.metrics.memoryPercent?.toFixed(1) ?? '—'}%</div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">Disk</div>
                <div className="text-base font-medium font-mono-nums text-[var(--text-primary)]">
                  {nodeHealth.metrics.diskPercent?.toFixed(1) ?? '—'}%
                </div>
                <div className="text-xs text-[var(--text-secondary)]">
                  {nodeHealth.metrics.diskUsedGb?.toFixed(0) ?? '?'}/{nodeHealth.metrics.diskTotalGb?.toFixed(0) ?? '?'} GB
                </div>
              </div>
              <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                <div className="text-xs uppercase text-[var(--text-secondary)] mb-1">RPC Latency</div>
                <div className={`text-base font-medium font-mono-nums ${
                  nodeHealth.metrics.rpcLatencyMs > 500 ? 'text-[var(--critical)]' : 
                  nodeHealth.metrics.rpcLatencyMs > 100 ? 'text-[var(--warning)]' : 'text-[var(--success)]'
                }`}>{nodeHealth.metrics.rpcLatencyMs ?? '—'}ms</div>
              </div>
            </div>

            {/* Client Version + TxPool */}
            <div className="flex flex-wrap gap-4 mt-3 text-xs text-[var(--text-secondary)]">
              <span>Client: <span className="text-[var(--text-secondary)]">{nodeHealth.metrics.clientVersion || 'Unknown'}</span></span>
              <span>TxPool: <span className="text-[var(--text-secondary)]">{nodeHealth.metrics.txPoolPending ?? 0} pending / {nodeHealth.metrics.txPoolQueued ?? 0} queued</span></span>
              <span>Syncing: <span className={nodeHealth.metrics.isSyncing ? 'text-[var(--warning)]' : 'text-[var(--success)]'}>{nodeHealth.metrics.isSyncing ? 'Yes' : 'No'}</span></span>
            </div>

            {/* Active Incidents */}
            {nodeHealth.incidents.filter(i => i.status === 'active').length > 0 && (
              <div className="mt-4 pt-3 border-t border-[var(--border-input)]">
                <div className="text-xs font-medium text-[var(--critical)] mb-2">⚠ Active Incidents</div>
                <div className="space-y-1">
                  {nodeHealth.incidents.filter(i => i.status === 'active').map((inc, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs">
                      <span className={`px-1.5 py-0.5 rounded-xl text-xs font-medium ${
                        inc.severity === 'critical' ? 'bg-[var(--critical)]/20 text-[var(--critical)]' :
                        inc.severity === 'warning' ? 'bg-[var(--warning)]/20 text-[var(--warning)]' :
                        'bg-[var(--text-secondary)]/20 text-[var(--text-secondary)]'
                      }`}>{inc.severity}</span>
                      <span className="text-[var(--text-secondary)]">{inc.title}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* No matching node — show masternode type based on contract status */}
        {!nodeHealth && detail && (
          <div className="card-xdc border border-[var(--warning)]/20 bg-gradient-to-r from-[var(--warning)]/5 to-transparent">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 rounded-xl bg-[var(--warning)]/10 text-[var(--warning)] flex items-center justify-center">
                <AlertTriangle className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Unmonitored Node</h2>
                <p className="text-xs text-[var(--text-secondary)]">
                  This masternode is not registered in XDCNetOwn monitoring
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 mb-4">
              {detail.status === 'active' ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border bg-[var(--success)]/10 text-[var(--success)] border-[var(--success)]/20">
                  <Pickaxe className="w-3 h-3" />
                  ⛏ Masternode (Active)
                </span>
              ) : detail.status === 'standby' ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20">
                  <Clock className="w-3 h-3" />
                  ⏳ Standby
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-xl border bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20">
                  <AlertTriangle className="w-3 h-3" />
                  Penalized
                </span>
              )}
            </div>

            <div className="text-sm text-[var(--text-secondary)]">
              <p>
                Install the XDCNetOwn agent on this node to monitor its health and performance.
              </p>
            </div>
          </div>
        )}

        {/* Stats Grid */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-3">
              <Users className="w-5 h-5 text-[var(--accent-blue)]" />
              <span className="text-sm text-[var(--text-secondary)]">Voters</span>
            </div>
            <div className="text-2xl font-medium font-mono-nums">{detail.voters.length}</div>
          </div>
          
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-3">
              <Coins className="w-5 h-5 text-[var(--success)]" />
              <span className="text-sm text-[var(--text-secondary)]">Voter Stake</span>
            </div>
            <div className="text-2xl font-medium font-mono-nums">{totalVoterStake.toLocaleString('en-US', { maximumFractionDigits: 0 })}</div>
          </div>
          
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-3">
              <Activity className="w-5 h-5 text-[var(--warning)]" />
              <span className="text-sm text-[var(--text-secondary)]">Self Stake %</span>
            </div>
            <div className="text-2xl font-medium font-mono-nums">
              {totalStake > 0 ? (((totalStake - totalVoterStake) / totalStake) * 100).toFixed(1) : '0'}%
            </div>
          </div>
          
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-3">
              <PieChart className="w-5 h-5 text-[var(--purple)]" />
              <span className="text-sm text-[var(--text-secondary)]">Avg Voter Stake</span>
            </div>
            <div className="text-2xl font-medium font-mono-nums">
              {detail.voters.length > 0 
                ? (totalVoterStake / detail.voters.length).toLocaleString('en-US', { maximumFractionDigits: 0 })
                : '0'}
            </div>
          </div>
        </div>

        {/* Delegation Breakdown (Issue #698) — self vs delegated stake + stake-change history */}
        <DelegationSection address={detail.address} />
        
        {/* Voters Section */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Voters Table */}
          <div className="card-xdc lg:col-span-2">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
                <Users className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Voters</h2>
                <p className="text-xs text-[var(--text-secondary)]">All delegators to this masternode</p>
              </div>
            </div>
            
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--border-input)]">
                    <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-secondary)]">Rank</th>
                    <th className="text-left py-3 px-4 text-xs font-medium text-[var(--text-secondary)]">Address</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-[var(--text-secondary)]">Stake (XDC)</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-[var(--text-secondary)]">Share</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {detail.voters.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-[var(--text-secondary)]">No voters found</td>
                    </tr>
                  ) : (
                    detail.voters.map((voter, index) => {
                      const voterStake = parseFloat(voter.stake.replace(/,/g, ''));
                      const share = totalStake > 0 ? (voterStake / totalStake) * 100 : 0;
                      
                      return (
                        <tr key={voter.address} className="hover:bg-[var(--bg-hover)]">
                          <td className="py-3 px-4">
                            <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-medium ${
                              index < 3 ? 'bg-[var(--accent-blue)]/20 text-[var(--accent-blue)]' : 'bg-[var(--bg-hover)] text-[var(--text-secondary)]'
                            }`}>
                              {index + 1}
                            </span>
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-sm">{truncateAddress(voter.xdcAddress)}</span>
                              <CopyButton text={voter.xdcAddress} />
                            </div>
                          </td>
                          <td className="py-3 px-4 text-right font-mono-nums">{voter.stake}</td>
                          <td className="py-3 px-4 text-right">
                            <span className={share > 10 ? 'text-[var(--accent-blue)]' : 'text-[var(--text-secondary)]'}>
                              {share.toFixed(2)}%
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
          
          {/* Voter Distribution Chart */}
          <div className="card-xdc">
            <div className="flex items-center gap-3 mb-6">
              <div className="w-10 h-10 rounded-xl bg-[rgba(16,185,129,0.1)] flex items-center justify-center text-[var(--success)]">
                <PieChart className={ICON_CARD} />
              </div>
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Stake Distribution</h2>
                <p className="text-xs text-[var(--text-secondary)]">Top voters by stake</p>
              </div>
            </div>
            
            {detail.voters.length > 0 ? (
              <VoterPieChart voters={detail.voters} totalStake={totalStake} />
            ) : (
              <div className="text-center py-8 text-[var(--text-secondary)]">No voter data</div>
            )}
          </div>
        </div>

        {/* Equivocation Evidence (Issue #736) — rendered only when duplicate-signing was recorded */}
        <EquivocationSection address={detail.address} />

        {/* Tx-Ordering Fairness (Issue #739) — rendered only when fairness/censorship evidence was recorded */}
        <CensorshipSection address={detail.address} />

        {/* Failover Pair (Issue #737) — failover history + TTR, rendered only for watched pairs with events */}
        <FailoverSection address={detail.address} />

        {/* Signing Grid (Issue #672) — last-N blocks signed/missed for this masternode */}
        <SigningGridPanel
          blocks={100}
          masternode={detail.address}
          title="Signing History"
          description="Last 100 blocks — signed vs missed slots for this masternode"
        />

        {/* Operator Reward Ledger (Epic #477) */}
        <RewardsSection address={detail.address} />

        {/* Economic Health Layer (Issue #433) — forecast, slashing risk, stake efficiency, missed-block cost */}
        <EconomicHealthSection address={detail.address} />
      </div>
    </DashboardLayout>
  );
}

function toXdcAddress(address: string): string {
  if (!address) return '';
  if (address.startsWith('0x')) {
    return 'xdc' + address.slice(2);
  }
  return address;
}
