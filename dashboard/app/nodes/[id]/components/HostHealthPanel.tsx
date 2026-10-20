'use client';

/**
 * HostHealthPanel — #1170 #1179 #1180 #1181 #1182 #1184
 * Agent-reported host saturation, data-disk filesystem, client process/unit,
 * network, boot time and hardware health. Fields the agent could not measure
 * are shown as "not measured", never as zero.
 */

import { useEffect, useState } from 'react';
import { Activity, AlertTriangle } from 'lucide-react';
import { Sparkline } from '@/components/charts/Sparkline';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import { formatBytes } from '@/lib/formatters';

interface HostHealthSample {
  collectedAt?: string;
  boot_time?: number;
  uptime_sec?: number;
  planned_maintenance?: boolean;
  saturation?: Record<string, number | undefined>;
  filesystem?: { inodes_used_pct?: number; inodes_free?: number; fs_readonly?: boolean; fs_mountpoint?: string; fs_device?: string };
  network?: Record<string, number | undefined>;
  client_process?: { cpu_pct?: number; rss_bytes?: number; open_fds?: number; threads?: number; uptime_sec?: number; container?: { cpu_pct?: number; mem_bytes?: number; restart_count?: number } };
  client_unit?: { manager?: string; unit?: string; active_state?: string; sub_state?: string; n_restarts?: number; result?: string; oom_killed?: boolean };
  hardware?: { nvme_percentage_used?: number; nvme_critical_warning?: number; temp_max_c?: number; ecc_uncorrectable?: number; raid_degraded?: number };
}

type Level = 'ok' | 'warn' | 'crit' | 'none';
const LEVEL_COLOR: Record<Level, string> = {
  ok: 'var(--success)',
  warn: 'var(--warning)',
  crit: 'var(--critical)',
  none: 'var(--text-tertiary)',
};

const level = (v: number | undefined, warn: number, crit: number): Level =>
  v === undefined ? 'none' : v >= crit ? 'crit' : v >= warn ? 'warn' : 'ok';

function Tile({ label, value, unit, lvl = 'none' }: { label: string; value: string | number | undefined; unit?: string; lvl?: Level }) {
  const measured = value !== undefined && value !== '';
  return (
    <div className="p-3 rounded-xl bg-[var(--bg-hover)] border border-[var(--border-subtle)]" aria-label={`${label}: ${measured ? `${value}${unit ?? ''}` : 'not measured'}`}>
      <div className="text-xs uppercase tracking-wide text-[var(--text-tertiary)] font-medium mb-1">{label}</div>
      {measured ? (
        <div className="text-base font-medium font-mono-nums" style={{ color: LEVEL_COLOR[lvl] }}>
          {value}
          {unit && <span className="text-xs font-normal text-[var(--text-tertiary)] ml-1">{unit}</span>}
        </div>
      ) : (
        <div className="text-sm text-[var(--text-muted)]">not measured</div>
      )}
    </div>
  );
}

const f1 = (v: number | undefined) => (v === undefined ? undefined : Number(v.toFixed(1)));

function fmtUptime(sec?: number): string | undefined {
  if (sec === undefined) return undefined;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((sec % 3600) / 60)}m`;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4">
      <h3 className="text-xs uppercase tracking-wider text-[var(--text-muted)] font-medium mb-2">{title}</h3>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">{children}</div>
    </section>
  );
}

export default function HostHealthPanel({ nodeId }: { nodeId: string }) {
  const [latest, setLatest] = useState<HostHealthSample | null>(null);
  const [series, setSeries] = useState<HostHealthSample[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/v1/nodes/${nodeId}/host-health?hours=6`, { cache: 'no-store', signal: ctrl.signal });
        if (res.ok) {
          const json = await res.json();
          setLatest(json?.data?.latest ?? null);
          setSeries(json?.data?.series ?? []);
        }
      } catch {
        /* optional panel: stay empty */
      } finally {
        if (!ctrl.signal.aborted) setLoaded(true);
      }
    })();
    return () => ctrl.abort();
  }, [nodeId]);

  const spark = (pick: (s: HostHealthSample) => number | undefined) =>
    series.map(pick).filter((v): v is number => v !== undefined);

  if (!loaded) return null;

  if (!latest) {
    return (
      <div className="card-xdc">
        <div className="flex items-center gap-3 mb-3">
          <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          <h2 className="text-base font-medium">Host Health</h2>
        </div>
        <div className="text-center py-6 text-[var(--text-muted)] text-sm">
          <Activity className={`${ICON_EMPTY} mx-auto mb-2 opacity-30`} />
          <p>No host health reported yet.</p>
          <p className="text-xs mt-1">Upgrade the agent to report saturation, filesystem, unit and hardware health.</p>
        </div>
      </div>
    );
  }

  const sat = latest.saturation;
  const fs = latest.filesystem;
  const net = latest.network;
  const cp = latest.client_process;
  const cu = latest.client_unit;
  const hw = latest.hardware;
  const restarts = cu?.n_restarts ?? cp?.container?.restart_count;

  return (
    <div className="card-xdc">
      <div className="flex items-center gap-3 mb-4">
        <Activity className={`${ICON_CARD} text-[var(--accent-blue)]`} />
        <div className="flex-1">
          <h2 className="text-base font-medium">Host Health</h2>
          <p className="text-xs text-[var(--text-muted)]">From the agent, last sample {latest.collectedAt ? new Date(latest.collectedAt).toLocaleTimeString() : 'unknown'}</p>
        </div>
        {fs?.fs_readonly && (
          <span className="flex items-center gap-1 px-2 py-1 rounded-xl text-xs font-medium text-[var(--critical)] border border-[var(--critical)]">
            <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" /> read-only filesystem
          </span>
        )}
      </div>

      <Section title="Client service">
        <Tile label="Unit state" value={cu?.active_state ? `${cu.active_state}${cu.sub_state ? `/${cu.sub_state}` : ''}` : undefined} lvl={cu?.active_state === 'failed' ? 'crit' : cu?.active_state === 'active' || cu?.active_state === 'running' ? 'ok' : 'warn'} />
        <Tile label="Restarts" value={restarts} lvl={level(restarts, 1, 3)} />
        <Tile label="Client CPU" value={f1(cp?.cpu_pct)} unit="%" />
        <Tile label="Client RSS" value={cp?.rss_bytes === undefined ? undefined : formatBytes(cp.rss_bytes)} />
        <Tile label="Open FDs" value={cp?.open_fds} />
        <Tile label="Threads" value={cp?.threads} />
        <Tile label="Client uptime" value={fmtUptime(cp?.uptime_sec)} />
        <Tile label="Host uptime" value={fmtUptime(latest.uptime_sec)} />
      </Section>

      <Section title="Saturation">
        <Tile label="Memory PSI" value={f1(sat?.psi_memory_some_pct)} unit="%" lvl={level(sat?.psi_memory_some_pct, 20, 40)} />
        <Tile label="IO PSI" value={f1(sat?.psi_io_some_pct)} unit="%" lvl={level(sat?.psi_io_some_pct, 30, 60)} />
        <Tile label="CPU PSI" value={f1(sat?.psi_cpu_some_pct)} unit="%" lvl={level(sat?.psi_cpu_some_pct, 30, 60)} />
        <Tile label="Disk busy" value={f1(sat?.io_util_pct)} unit="%" lvl={level(sat?.io_util_pct, 70, 90)} />
        <Tile label="IO await" value={f1(sat?.io_await_ms)} unit="ms" />
        <Tile label="Load 1m / 5m" value={sat?.load1 === undefined ? undefined : `${f1(sat.load1)} / ${f1(sat.load5)}`} />
        <Tile label="Swap used" value={f1(sat?.swap_used_pct)} unit="%" lvl={level(sat?.swap_used_pct, 50, 80)} />
        <Tile label="OOM kills" value={sat?.oom_kills_delta} lvl={sat?.oom_kills_delta ? 'crit' : 'ok'} />
      </Section>

      <Section title="Data filesystem">
        <Tile label="Mount" value={fs?.fs_mountpoint} />
        <Tile label="Inodes used" value={f1(fs?.inodes_used_pct)} unit="%" lvl={level(fs?.inodes_used_pct, 80, 90)} />
        <Tile label="Inodes free" value={fs?.inodes_free} />
        <Tile label="Mode" value={fs?.fs_readonly === undefined ? undefined : fs.fs_readonly ? 'read-only' : 'read-write'} lvl={fs?.fs_readonly ? 'crit' : 'ok'} />
      </Section>

      <Section title="Network">
        <Tile label="RX errors" value={f1(net?.net_rx_err_pct)} unit="%" lvl={level(net?.net_rx_err_pct, 0.5, 1)} />
        <Tile label="TX errors" value={f1(net?.net_tx_err_pct)} unit="%" lvl={level(net?.net_tx_err_pct, 0.5, 1)} />
        <Tile label="Drops" value={f1(net?.net_drop_pct)} unit="%" lvl={level(net?.net_drop_pct, 0.5, 1)} />
        <Tile label="TCP retransmits" value={f1(net?.tcp_retrans_pct)} unit="%" lvl={level(net?.tcp_retrans_pct, 2, 5)} />
        <Tile label="Conntrack used" value={f1(net?.conntrack_used_pct)} unit="%" lvl={level(net?.conntrack_used_pct, 60, 80)} />
        <Tile label="System FDs used" value={f1(net?.fd_used_pct)} unit="%" lvl={level(net?.fd_used_pct, 70, 90)} />
      </Section>

      <Section title="Hardware">
        <Tile label="NVMe wear" value={f1(hw?.nvme_percentage_used)} unit="%" lvl={level(hw?.nvme_percentage_used, 80, 95)} />
        <Tile label="Hottest sensor" value={f1(hw?.temp_max_c)} unit="C" lvl={level(hw?.temp_max_c, 75, 85)} />
        <Tile label="ECC uncorrectable" value={hw?.ecc_uncorrectable} lvl={hw?.ecc_uncorrectable ? 'crit' : 'ok'} />
        <Tile label="RAID degraded" value={hw?.raid_degraded} lvl={hw?.raid_degraded ? 'crit' : 'ok'} />
      </Section>

      {series.length > 1 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-3 border-t border-[var(--border-subtle)]">
          {[
            { label: 'Disk busy %', data: spark((s) => s.saturation?.io_util_pct) },
            { label: 'Memory PSI %', data: spark((s) => s.saturation?.psi_memory_some_pct) },
            { label: 'Client RSS', data: spark((s) => s.client_process?.rss_bytes) },
          ].map((c) => (
            <div key={c.label}>
              <div className="text-xs text-[var(--text-muted)] mb-1">{c.label}, last 6h</div>
              <Sparkline data={c.data} width={200} height={36} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
