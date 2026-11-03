'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { ErrorState } from '@/components/ui';
import { startVisibilityPolling } from '@/lib/hooks/useVisibilityPolling';
import { fetchErrorMessage } from '@/lib/v2-helpers';

const V2_BACKOFF_BASE_MS = 5_000;
const V2_BACKOFF_MAX_MS = 60_000;
// #400: consecutive hard failures before the page gives up on the stale-data
// banner and shows a dedicated error state with a manual retry.
const V2_MAX_CONSECUTIVE_FAILURES = 3;

interface NetworkStats {
  bestBlock: number;
  avgBlockTime: number;
  gasPrice: string;
  gasLimit: number;
  activeNodes: number;
  totalTransactions: number;
  tps: number;
  pendingTxs: number;
  epoch?: { number: number; progress: number; blocksRemaining: number };
  lastBlocks?: Array<{ number: number; hash: string; txCount: number; gasUsed: number; gasLimit: number; time: string; miner: string }>;
  blockTimes?: number[];
  txsPerBlock?: number[];
  timestamp?: string;
  stale?: boolean;
}

function MiniBlockTimeChart({ data }: { data: number[] }) {
  if (!data || data.length < 2) return null;
  const min = Math.min(...data), max = Math.max(...data);
  const range = max - min || 1;
  const w = 200, h = 40;
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * w},${h - ((v - min) / range) * (h - 6) - 3}`).join(' ');
  return (
    <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ display: 'block' }}>
      <polyline points={pts} fill="none" stroke="#0AD4FF" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function StatCard({ label, value, sub, color, icon }: { label: string; value: string | number; sub?: string; color?: string; icon?: string }) {
  return (
    <div className="glass-card" style={{ padding: 20, animationDelay: '0.1s' }}>
      {icon && <div style={{ fontSize: 20, marginBottom: 8 }}>{icon}</div>}
      <div style={{ fontSize: 9, fontWeight: 600, color: 'var(--text-tertiary)', letterSpacing: '.1em', marginBottom: 8 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.04em', color: color || 'white' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 4 }}>{sub}</div>}
    </div>
  );
}

export default function V2NetworkPage() {
  const [stats, setStats] = useState<NetworkStats | null>(null);
  const [statsStale, setStatsStale] = useState(false);
  const [masternodeCount, setMasternodeCount] = useState<{ active: number; standby: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const retryDelayRef = useRef(V2_BACKOFF_BASE_MS);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consecutiveFailuresRef = useRef(0);

  const fetchData = useCallback(async () => {
    const scheduleRetry = () => {
      retryDelayRef.current = Math.min(retryDelayRef.current * 2, V2_BACKOFF_MAX_MS);
      retryTimerRef.current = setTimeout(fetchData, retryDelayRef.current);
    };
    // Hard failures (HTTP errors, network exceptions) count toward the
    // full-page error state; stale-but-ok responses only drive the banner.
    const recordFailure = (err: unknown, fallback: string) => {
      consecutiveFailuresRef.current += 1;
      setStatsStale(true);
      if (consecutiveFailuresRef.current >= V2_MAX_CONSECUTIVE_FAILURES) {
        setError(fetchErrorMessage(err, fallback));
      }
      scheduleRetry();
    };
    try {
      const [netRes, mnActiveRes, mnStandbyRes] = await Promise.all([
        fetch('/api/v1/network/stats', { cache: 'no-store' }),
        // #553: filtered count queries — pagination.total carries the real
        // counts without downloading the full validator set.
        fetch('/api/v1/masternodes?filter=active&limit=1', { cache: 'no-store' }),
        fetch('/api/v1/masternodes?filter=standby&limit=1', { cache: 'no-store' }),
      ]);

      if (netRes.ok) {
        const d = await netRes.json();
        const parsed = d.data || d;
        setStats(parsed);
        if (parsed.stale) {
          setStatsStale(true);
          scheduleRetry();
        } else {
          setStatsStale(false);
          setError(null);
          consecutiveFailuresRef.current = 0;
          retryDelayRef.current = V2_BACKOFF_BASE_MS;
        }
      } else {
        recordFailure(new Error(`Network stats request failed (${netRes.status})`), 'Failed to load network stats');
      }
      if (mnActiveRes.ok && mnStandbyRes.ok) {
        // #553: payload is { success, data: { pagination: { total } } }.
        const da = await mnActiveRes.json();
        const ds = await mnStandbyRes.json();
        setMasternodeCount({
          active: (da.data ?? da).pagination?.total ?? 0,
          standby: (ds.data ?? ds).pagination?.total ?? 0,
        });
      }
    } catch (e) {
      recordFailure(e, 'Failed to fetch network data');
    } finally {
      setLoading(false);
    }
  }, []);

  // Manual retry from the error state: reset backoff and the failure counter
  // so the page recovers immediately instead of waiting out the backoff timer.
  const handleManualRetry = useCallback(() => {
    consecutiveFailuresRef.current = 0;
    retryDelayRef.current = V2_BACKOFF_BASE_MS;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    setError(null);
    void fetchData();
  }, [fetchData]);

  useEffect(() => {
    const stop = startVisibilityPolling(fetchData, 15000);
    return () => {
      stop();
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [fetchData]);

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
        <div style={{ width: 36, height: 36, borderRadius: '50%', border: '2px solid rgba(255,255,255,0.05)', borderTop: '2px solid rgba(0,212,255,0.8)', animation: 'spin 0.8s linear infinite' }} />
      </div>
    );
  }

  // #400: dedicated error state after repeated failures when there is no data
  // to show. With a previous snapshot on screen, the stale-data banner (below)
  // stays visible instead and auto-retry continues in the background.
  if (error && !stats) {
    return (
      <div className="glass-card" style={{ marginTop: 24 }}>
        <ErrorState
          title="Unable to load network stats"
          message={error}
          onRetry={handleManualRetry}
        />
      </div>
    );
  }

  const epoch = stats?.epoch;
  const lastBlocks = stats?.lastBlocks || [];

  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: statsStale ? 12 : 24, flexWrap: 'wrap', gap: 12, opacity: 0, animation: 'fadeUp .8s ease .1s forwards' }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.04em', background: 'linear-gradient(135deg,white 60%,rgba(10,132,255,0.6))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', margin: 0 }}>Network Stats</h1>
          <p style={{ fontSize: 12, color: statsStale ? 'rgba(251,191,36,0.7)' : 'var(--text-tertiary)', marginTop: 4 }}>
            {statsStale ? 'Stats temporarily unavailable — retrying automatically' : 'XDC Network live metrics · auto-refresh 15s'}
          </p>
        </div>
        <button onClick={fetchData} style={{ padding: '8px 16px', borderRadius: 10, background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: 'rgba(0,212,255,0.9)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
          ↺ Refresh
        </button>
      </div>

      {/* Degraded state banner */}
      {statsStale && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', marginBottom: 20, borderRadius: 10, background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.25)', color: 'rgba(251,191,36,0.9)', fontSize: 12, animation: 'fadeUp .4s ease forwards' }}>
          <span style={{ fontSize: 14 }}>&#9888;</span>
          <span>Network stats are temporarily unavailable. Values shown may be stale.</span>
        </div>
      )}

      {/* Main Stats */}
      <div style={{ opacity: statsStale ? 0.55 : 1, transition: 'opacity 0.3s' }}>
        <div className="v2-grid-4" style={{ marginBottom: 16 }}>
          <StatCard label="BEST BLOCK" value={(stats?.bestBlock || 0).toLocaleString()} color="#0AD4FF" icon="⛓" sub="network tip" />
          <StatCard label="TPS" value={(stats?.tps || 0).toFixed(2)} color="#30D158" icon="⚡" sub="transactions/sec" />
          <StatCard label="ACTIVE NODES" value={stats?.activeNodes || 0} color="#BF5AF2" icon="⬡" sub="online validators" />
          <StatCard label="PENDING TXS" value={(stats?.pendingTxs || 0).toLocaleString()} color="#FF9F0A" icon="⏳" sub="in mempool" />
        </div>

        <div className="v2-grid-4" style={{ marginBottom: 16 }}>
          <StatCard label="AVG BLOCK TIME" value={`${(stats?.avgBlockTime || 0).toFixed(2)}s`} color="#0AD4FF" sub="target: 2s" />
          <StatCard label="TOTAL TXS" value={stats?.totalTransactions ? `${(stats.totalTransactions / 1e6).toFixed(2)}M` : '0'} color="#30D158" sub="all time" />
          <StatCard label="ACTIVE MASTERNODES" value={masternodeCount?.active || 0} color="#FF9F0A" sub={`${masternodeCount?.standby || 0} standby`} />
          <StatCard label="GAS PRICE" value={stats?.gasPrice || '0'} color="#BF5AF2" sub="gwei" />
        </div>
      </div>

      {/* Epoch Progress */}
      {epoch && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 16, animationDelay: '0.2s' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', letterSpacing: '.06em' }}>EPOCH PROGRESS</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: '#0AD4FF', marginTop: 4 }}>Epoch #{epoch.number}</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 28, fontWeight: 800, color: 'var(--text-primary)' }}>{Math.round(epoch.progress * 100)}%</div>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>{epoch.blocksRemaining?.toLocaleString()} blocks remaining</div>
            </div>
          </div>
          <div style={{ height: 8, background: 'var(--border-subtle)', borderRadius: 4, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${Math.min(epoch.progress * 100, 100)}%`, background: 'linear-gradient(90deg,#0AD4FF,#0A84FF)', borderRadius: 4, transition: 'width 0.5s ease' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 10, color: 'rgba(255,255,255,0.25)' }}>
            <span>Start</span>
            <span>{Math.round(epoch.progress * 100)}% complete</span>
            <span>End</span>
          </div>
        </div>
      )}

      {/* Block time chart */}
      {stats?.blockTimes && stats.blockTimes.length > 0 && (
        <div className="glass-card" style={{ padding: 20, marginBottom: 16, animationDelay: '0.25s' }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 12, letterSpacing: '.06em' }}>BLOCK TIME TREND</div>
          <MiniBlockTimeChart data={stats.blockTimes} />
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 10, color: 'rgba(255,255,255,0.25)' }}>
            <span>Min: {Math.min(...stats.blockTimes).toFixed(1)}s</span>
            <span>Avg: {(stats.blockTimes.reduce((a, b) => a + b, 0) / stats.blockTimes.length).toFixed(2)}s</span>
            <span>Max: {Math.max(...stats.blockTimes).toFixed(1)}s</span>
          </div>
        </div>
      )}

      {/* Recent Blocks */}
      {lastBlocks.length > 0 && (
        <div className="glass-card" style={{ padding: 20, animationDelay: '0.3s' }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 14, letterSpacing: '.06em' }}>RECENT BLOCKS</div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  {['Block', 'Hash', 'Txs', 'Gas Used', 'Time'].map(h => (
                    <th key={h} style={{ textAlign: 'left', padding: '6px 10px', fontSize: 9, fontWeight: 600, color: 'rgba(255,255,255,0.25)', letterSpacing: '.08em', textTransform: 'uppercase', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {lastBlocks.slice(0, 10).map((b) => (
                  <tr key={b.hash || b.number} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)' }}>
                    <td style={{ padding: '8px 10px', color: '#0AD4FF', fontFamily: "'JetBrains Mono',monospace", fontWeight: 700 }}>#{b.number?.toLocaleString()}</td>
                    <td style={{ padding: '8px 10px', color: 'var(--text-secondary)', fontFamily: "'JetBrains Mono',monospace", fontSize: 10 }}>{b.hash?.slice(0, 14)}…</td>
                    <td style={{ padding: '8px 10px', color: '#30D158', fontWeight: 600 }}>{b.txCount}</td>
                    <td style={{ padding: '8px 10px', color: 'var(--text-secondary)' }}>{b.gasUsed ? `${(b.gasUsed / 1e6).toFixed(1)}M` : '0'}</td>
                    <td style={{ padding: '8px 10px', color: 'var(--text-tertiary)', fontSize: 11 }}>
                      {b.time ? new Date(b.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Health indicators */}
      <div className="glass-card" style={{ padding: 20, marginTop: 16, animationDelay: '0.35s' }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 14, letterSpacing: '.06em' }}>NETWORK HEALTH INDICATORS</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 10 }}>
          {[
            { label: 'Block Production', ok: (stats?.avgBlockTime || 0) < 5, detail: `${(stats?.avgBlockTime || 0).toFixed(2)}s avg` },
            { label: 'Active Masternodes', ok: (masternodeCount?.active || 0) >= 100, detail: `${masternodeCount?.active || 0}/108 required` },
            { label: 'TPS', ok: (stats?.tps || 0) >= 0, detail: `${(stats?.tps || 0).toFixed(2)} tx/s` },
            { label: 'Pending Txs', ok: (stats?.pendingTxs || 0) < 10000, detail: `${(stats?.pendingTxs || 0).toLocaleString()} pending` },
          ].map((ind) => (
            <div key={ind.label} style={{ padding: '10px 12px', borderRadius: 10, background: ind.ok ? 'rgba(48,209,88,0.06)' : 'rgba(255,69,58,0.06)', border: `1px solid ${ind.ok ? 'rgba(48,209,88,0.15)' : 'rgba(255,69,58,0.15)'}` }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <div style={{ width: 6, height: 6, borderRadius: '50%', background: ind.ok ? '#30D158' : '#FF453A' }} />
                <span style={{ fontSize: 11, fontWeight: 600, color: 'rgba(255,255,255,0.7)' }}>{ind.label}</span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{ind.detail}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

