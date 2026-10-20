/**
 * lib/host-alerts.ts — alert evaluation for the agent host-health block
 * (#1170 #1179 #1180 #1181 #1182 #1184).
 *
 * Deliberately separate from lib/alert-engine.ts: it runs only from the
 * default-OFF HostAlerts job (JOB_HOST_ALERTS_ENABLED) and writes
 * skynet.alerts directly with a deterministic fingerprint (one active alert
 * per node and type), auto-resolving when the condition clears.
 *
 * Measured/unmeasured contract: a signal the agent did not report (absent
 * field, old agent, missing tool) can neither fire nor resolve an alert.
 * Thresholds are conservative defaults, overridable via HOST_ALERT_* env.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import type { HostHealth } from '@/lib/host-health';
import {
  HOST_HEALTH_RECENT_SQL,
  HOST_HEALTH_BOOTS_SQL,
  pruneHostHealth,
  type QueryFn,
} from '@/lib/db/queries/host-health';
import { pruneExecMetrics } from '@/lib/db/queries/node-exec-metrics';

export const HOST_ALERT_TYPES = [
  'host_crash_loop',
  'host_unit_failed',
  'host_unexpected_reboot',
  'host_fs_readonly',
  'host_inode_exhaustion',
  'host_oom_kill',
  'host_memory_pressure',
  'host_io_saturation',
  'host_net_errors',
  'host_conntrack_high',
  'host_fd_exhaustion',
  'host_disk_wear',
  'host_over_temperature',
  'host_raid_degraded',
  'host_client_memory',
] as const;
export type HostAlertType = (typeof HOST_ALERT_TYPES)[number];

export interface HostAlertThresholds {
  crashLoopRestarts: number; // restarts within crashLoopWindowMin
  crashLoopWindowMin: number;
  inodePct: number;
  psiMemoryPct: number; // sustained psiWindowMin
  psiWindowMin: number;
  ioUtilPct: number; // sustained ioWindowMin
  ioWindowMin: number;
  netErrPct: number; // sustained netWindowMin
  netWindowMin: number;
  conntrackPct: number;
  fdPct: number;
  diskWearPct: number;
  tempC: number; // sustained tempWindowMin
  tempWindowMin: number;
  oomWindowMin: number;
  clientRssBytes: number; // 0 disables
  rebootWindowHours: number;
}

function envNum(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const v = Number(env[key]);
  return env[key] !== undefined && env[key] !== '' && Number.isFinite(v) && v >= 0 ? v : def;
}

export function hostAlertThresholds(env: NodeJS.ProcessEnv = process.env): HostAlertThresholds {
  return {
    crashLoopRestarts: envNum(env, 'HOST_ALERT_CRASHLOOP_RESTARTS', 3),
    crashLoopWindowMin: 15,
    inodePct: envNum(env, 'HOST_ALERT_INODE_PCT', 90),
    psiMemoryPct: envNum(env, 'HOST_ALERT_PSI_MEMORY_PCT', 40),
    psiWindowMin: 5,
    ioUtilPct: envNum(env, 'HOST_ALERT_IO_UTIL_PCT', 90),
    ioWindowMin: 5,
    netErrPct: envNum(env, 'HOST_ALERT_NET_ERR_PCT', 1),
    netWindowMin: 10,
    conntrackPct: envNum(env, 'HOST_ALERT_CONNTRACK_PCT', 80),
    fdPct: envNum(env, 'HOST_ALERT_FD_PCT', 90),
    diskWearPct: envNum(env, 'HOST_ALERT_DISK_WEAR_PCT', 80),
    tempC: envNum(env, 'HOST_ALERT_TEMP_C', 80),
    tempWindowMin: 5,
    oomWindowMin: 15,
    clientRssBytes: envNum(env, 'HOST_ALERT_CLIENT_RSS_GB', 0) * 1024 ** 3,
    rebootWindowHours: envNum(env, 'HOST_ALERT_REBOOT_WINDOW_HOURS', 6),
  };
}

export interface HostSample {
  at: number; // ms epoch
  data: HostHealth;
}

export interface HostFinding {
  type: HostAlertType;
  /** Distinguishes alerts of the same type that must not dedupe (reboots). */
  key?: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message: string;
}

const MIN = 60_000;

/** Samples inside the trailing window of the newest sample. */
function within(samples: HostSample[], windowMin: number): HostSample[] {
  const end = samples[samples.length - 1]!.at;
  return samples.filter((s) => end - s.at <= windowMin * MIN);
}

/**
 * True when every sample in the window satisfies pred AND the samples span at
 * least 60% of the window (a freshly started agent cannot prove "for 5 min").
 */
function sustained(samples: HostSample[], windowMin: number, pred: (d: HostHealth) => boolean): boolean {
  const w = within(samples, windowMin);
  if (w.length < 2) return false;
  if (w[w.length - 1]!.at - w[0]!.at < windowMin * MIN * 0.6) return false;
  return w.every((s) => pred(s.data));
}

const gt = (v: number | undefined, t: number): boolean => v !== undefined && v > t;
const ge = (v: number | undefined, t: number): boolean => v !== undefined && v >= t;

function restartCounter(d: HostHealth): number | undefined {
  return d.client_unit?.n_restarts ?? d.client_process?.container?.restart_count;
}

/** Pure evaluation of one node's recent samples (ascending by time). */
export function evaluateHostSamples(samples: HostSample[], t: HostAlertThresholds): HostFinding[] {
  if (samples.length === 0) return [];
  const out: HostFinding[] = [];
  const latest = samples[samples.length - 1]!.data;

  // #1181: failed unit / crash loop
  if (latest.client_unit?.active_state === 'failed') {
    out.push({
      type: 'host_unit_failed', severity: 'critical',
      title: 'Client service failed',
      message: `${latest.client_unit.unit ?? 'client unit'} is in the failed state (result: ${latest.client_unit.result ?? 'unknown'}).`,
    });
  }
  const rw = within(samples, t.crashLoopWindowMin).map((s) => restartCounter(s.data)).filter((v): v is number => v !== undefined);
  if (rw.length >= 2) {
    const first = rw[0]!;
    const last = rw[rw.length - 1]!;
    const delta = last >= first ? last - first : last; // counter reset: count from zero
    if (delta >= t.crashLoopRestarts) {
      out.push({
        type: 'host_crash_loop', severity: 'critical',
        title: 'Client crash loop',
        message: `The client restarted ${delta} times in ${t.crashLoopWindowMin} minutes (threshold ${t.crashLoopRestarts}). Check its logs for the crash reason.`,
      });
    }
  }

  // #1180: filesystem health
  if (latest.filesystem?.fs_readonly === true) {
    out.push({
      type: 'host_fs_readonly', severity: 'critical',
      title: 'Data filesystem is read-only',
      message: `${latest.filesystem.fs_mountpoint ?? 'The datadir filesystem'} (${latest.filesystem.fs_device ?? 'unknown device'}) is mounted read-only. The kernel usually does this after IO errors; the client cannot write.`,
    });
  }
  if (gt(latest.filesystem?.inodes_used_pct, t.inodePct)) {
    out.push({
      type: 'host_inode_exhaustion', severity: 'warning',
      title: 'Inode exhaustion',
      message: `${latest.filesystem!.inodes_used_pct!.toFixed(1)}% of inodes used on ${latest.filesystem!.fs_mountpoint ?? 'the datadir filesystem'} (threshold ${t.inodePct}%), ${latest.filesystem!.inodes_free ?? '?'} free. Bytes free can still look healthy.`,
    });
  }

  // #1179: saturation
  const oomTotal = within(samples, t.oomWindowMin).reduce((n, s) => n + (s.data.saturation?.oom_kills_delta ?? 0), 0);
  if (oomTotal > 0) {
    out.push({
      type: 'host_oom_kill', severity: 'warning',
      title: 'OOM kills on host',
      message: `${oomTotal} process(es) were killed by the kernel OOM killer in the last ${t.oomWindowMin} minutes.`,
    });
  }
  if (sustained(samples, t.psiWindowMin, (d) => gt(d.saturation?.psi_memory_some_pct, t.psiMemoryPct))) {
    out.push({
      type: 'host_memory_pressure', severity: 'warning',
      title: 'Sustained memory pressure',
      message: `Memory PSI (some, avg10) stayed above ${t.psiMemoryPct}% for ${t.psiWindowMin} minutes; now ${latest.saturation?.psi_memory_some_pct?.toFixed(1)}%.`,
    });
  }
  if (sustained(samples, t.ioWindowMin, (d) => gt(d.saturation?.io_util_pct, t.ioUtilPct))) {
    out.push({
      type: 'host_io_saturation', severity: 'warning',
      title: 'Data disk IO saturated',
      message: `The datadir disk was more than ${t.ioUtilPct}% busy for ${t.ioWindowMin} minutes (await ${latest.saturation?.io_await_ms ?? '?'} ms). Slow sync is likely IO-bound.`,
    });
  }

  // #1182: network
  const netBad = (d: HostHealth) =>
    gt(Math.max(d.network?.net_rx_err_pct ?? -1, d.network?.net_tx_err_pct ?? -1, d.network?.net_drop_pct ?? -1), t.netErrPct);
  if (sustained(samples, t.netWindowMin, netBad)) {
    out.push({
      type: 'host_net_errors', severity: 'warning',
      title: 'Network packet errors or drops',
      message: `Packet errors or drops stayed above ${t.netErrPct}% for ${t.netWindowMin} minutes (rx err ${latest.network?.net_rx_err_pct ?? '?'}%, tx err ${latest.network?.net_tx_err_pct ?? '?'}%, drop ${latest.network?.net_drop_pct ?? '?'}%).`,
    });
  }
  if (gt(latest.network?.conntrack_used_pct, t.conntrackPct)) {
    out.push({
      type: 'host_conntrack_high', severity: 'warning',
      title: 'Conntrack table nearly full',
      message: `${latest.network!.conntrack_used_pct!.toFixed(1)}% of the conntrack table is used (threshold ${t.conntrackPct}%). New peer connections may be dropped.`,
    });
  }
  if (gt(latest.network?.fd_used_pct, t.fdPct)) {
    out.push({
      type: 'host_fd_exhaustion', severity: 'warning',
      title: 'System file descriptors nearly exhausted',
      message: `${latest.network!.fd_used_pct!.toFixed(1)}% of the system file-descriptor limit is in use (threshold ${t.fdPct}%).`,
    });
  }

  // #1184: hardware
  const hw = latest.hardware;
  if (gt(hw?.nvme_percentage_used, t.diskWearPct) || (hw?.nvme_critical_warning ?? 0) > 0) {
    const crit = ge(hw?.nvme_percentage_used, 95) || (hw?.nvme_critical_warning ?? 0) > 0;
    out.push({
      type: 'host_disk_wear', severity: crit ? 'critical' : 'warning',
      title: 'NVMe wear',
      message: `NVMe endpoint used ${hw?.nvme_percentage_used ?? '?'}% (threshold ${t.diskWearPct}%), critical warning flags ${hw?.nvme_critical_warning ?? 0}. Plan a replacement.`,
    });
  }
  if (sustained(samples, t.tempWindowMin, (d) => gt(d.hardware?.temp_max_c, t.tempC))) {
    out.push({
      type: 'host_over_temperature', severity: ge(hw?.temp_max_c, 90) ? 'critical' : 'warning',
      title: 'Host over temperature',
      message: `The hottest sensor stayed above ${t.tempC} C for ${t.tempWindowMin} minutes; now ${hw?.temp_max_c} C.`,
    });
  }
  if (gt(hw?.raid_degraded, 0)) {
    out.push({
      type: 'host_raid_degraded', severity: 'critical',
      title: 'RAID array degraded',
      message: `${hw!.raid_degraded} md array(s) are missing a member. Replace the failed disk before a second one fails.`,
    });
  }

  // #1170: client resource use (off unless HOST_ALERT_CLIENT_RSS_GB is set)
  if (t.clientRssBytes > 0 && gt(latest.client_process?.rss_bytes, t.clientRssBytes)) {
    out.push({
      type: 'host_client_memory', severity: 'warning',
      title: 'Client memory above limit',
      message: `The client process uses ${(latest.client_process!.rss_bytes! / 1024 ** 3).toFixed(1)} GiB RSS (limit ${(t.clientRssBytes / 1024 ** 3).toFixed(1)} GiB).`,
    });
  }
  return out;
}

export interface BootRow {
  boot_time: Date | string;
  planned: boolean;
}

/** Boot times closer than this are the same boot (btime drifts with clock steps). */
const BOOT_JITTER_MS = 120_000;

/**
 * #1181 scope: unexpected reboot. `boots` are the node's distinct boot times,
 * ascending. Alerts when the newest boot is within the window and differs from
 * the previous one, unless a planned-maintenance marker was reported on either
 * side of the reboot.
 */
export function detectUnexpectedReboot(boots: BootRow[], nowMs: number, windowHours: number): HostFinding | null {
  const clusters: { at: number; planned: boolean }[] = [];
  for (const b of boots) {
    const at = new Date(b.boot_time).getTime();
    if (!Number.isFinite(at)) continue;
    const last = clusters[clusters.length - 1];
    if (last && at - last.at <= BOOT_JITTER_MS) last.planned ||= b.planned;
    else clusters.push({ at, planned: b.planned });
  }
  if (clusters.length < 2) return null;
  const cur = clusters[clusters.length - 1]!;
  const prev = clusters[clusters.length - 2]!;
  if (nowMs - cur.at > windowHours * 3_600_000) return null;
  if (cur.planned || prev.planned) return null;
  // ponytail: 10-minute bucket keeps the fingerprint stable against btime jitter; a reboot straddling a bucket edge could alert twice.
  return {
    type: 'host_unexpected_reboot',
    key: String(Math.floor(cur.at / 600_000)),
    severity: 'warning',
    title: 'Unexpected host reboot',
    message: `The host booted at ${new Date(cur.at).toISOString()} with no planned-maintenance marker. Check power, kernel panics and OOM history.`,
  };
}

export interface HostAlertRunSummary {
  nodesEvaluated: number;
  fired: number;
  resolved: number;
  pruned: number;
}

const FRESH_MS = 10 * MIN;

export function hostAlertFingerprint(nodeId: string, f: Pick<HostFinding, 'type' | 'key'>): string {
  return `host-alert:${f.type}:${nodeId}${f.key ? `:${f.key}` : ''}`;
}

export interface RunHostAlertsDeps {
  q?: QueryFn;
  now?: () => number;
  thresholds?: HostAlertThresholds;
  /** Called for each newly fired alert; defaults to the shared channel delivery. */
  notify?: (alert: { id: number; nodeId: string; severity: HostFinding['severity']; title: string; message: string }) => Promise<void>;
  retentionDays?: number;
}

async function defaultNotify(a: { id: number; nodeId: string; severity: HostFinding['severity']; title: string; message: string }) {
  const { deliverAlert } = await import('@/lib/alert-delivery');
  await deliverAlert({
    id: a.id, node_id: a.nodeId, type: 'host_health', severity: a.severity, title: a.title,
    description: a.message, detected_at: new Date().toISOString(), status: 'active',
  });
}

/** One evaluation pass over every node with fresh host-health samples. */
export async function runHostAlerts(deps: RunHostAlertsDeps = {}): Promise<HostAlertRunSummary> {
  const q: QueryFn = deps.q ?? ((text, params) => query(text, params as any[]) as any);
  const nowMs = (deps.now ?? Date.now)();
  const t = deps.thresholds ?? hostAlertThresholds();
  const notify = deps.notify ?? defaultNotify;
  const summary: HostAlertRunSummary = { nodesEvaluated: 0, fired: 0, resolved: 0, pruned: 0 };

  const [recent, boots, active] = await Promise.all([
    q(HOST_HEALTH_RECENT_SQL, [Math.max(20, t.crashLoopWindowMin + 5)]),
    q(HOST_HEALTH_BOOTS_SQL, [Math.ceil(t.rebootWindowHours) + 1]),
    q(
      `SELECT id, node_id, fingerprint FROM skynet.alerts WHERE status = 'active' AND rule_type = ANY($1::text[])`,
      [HOST_ALERT_TYPES as unknown as string[]]
    ),
  ]);

  const byNode = new Map<string, { name: string; samples: HostSample[] }>();
  for (const r of recent.rows) {
    const e = byNode.get(r.node_id) ?? { name: r.node_name ?? r.node_id, samples: [] as HostSample[] };
    e.samples.push({ at: new Date(r.collected_at).getTime(), data: r.data as HostHealth });
    byNode.set(r.node_id, e);
  }
  const bootsByNode = new Map<string, BootRow[]>();
  for (const r of boots.rows) {
    const list = bootsByNode.get(r.node_id) ?? [];
    list.push({ boot_time: r.boot_time, planned: !!r.planned });
    bootsByNode.set(r.node_id, list);
  }
  const activeByNode = new Map<string, { id: number; fingerprint: string }[]>();
  for (const r of active.rows) {
    const list = activeByNode.get(r.node_id) ?? [];
    list.push({ id: Number(r.id), fingerprint: r.fingerprint });
    activeByNode.set(r.node_id, list);
  }

  for (const [nodeId, { name, samples }] of byNode) {
    // Stale data can neither prove nor clear a condition (node_offline covers silence).
    if (nowMs - samples[samples.length - 1]!.at > FRESH_MS) continue;
    summary.nodesEvaluated++;

    const findings = evaluateHostSamples(samples, t);
    const reboot = detectUnexpectedReboot(bootsByNode.get(nodeId) ?? [], nowMs, t.rebootWindowHours);
    if (reboot) findings.push(reboot);
    const firing = new Map(findings.map((f) => [hostAlertFingerprint(nodeId, f), f]));
    const open = activeByNode.get(nodeId) ?? [];
    const openFp = new Set(open.map((o) => o.fingerprint));

    for (const [fp, f] of firing) {
      if (openFp.has(fp)) continue;
      try {
        const ins = await q(
          `INSERT INTO skynet.alerts (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, NOW())
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [nodeId, name, f.type, f.severity, `${f.title}: ${name}`, f.message, fp]
        );
        if (ins.rows.length > 0) {
          summary.fired++;
          try {
            await notify({ id: Number(ins.rows[0].id), nodeId, severity: f.severity, title: `${f.title}: ${name}`, message: f.message });
          } catch (err: unknown) {
            logger.warn('[HostAlerts] delivery failed', { message: err instanceof Error ? err.message : String(err) });
          }
        }
      } catch (err: unknown) {
        logger.warn('[HostAlerts] insert failed', { message: err instanceof Error ? err.message : String(err) });
      }
    }

    for (const o of open) {
      if (firing.has(o.fingerprint)) continue;
      // Reboot alerts have no "condition" to clear; they expire with the window instead.
      const res = await q(`UPDATE skynet.alerts SET status = 'resolved', resolved_at = NOW() WHERE id = $1 AND status = 'active'`, [o.id]);
      summary.resolved += res.rowCount ?? 0;
    }
  }

  summary.pruned = await pruneHostHealth(q, deps.retentionDays ?? envNum(process.env, 'HOST_HEALTH_RETENTION_DAYS', 7)).catch(() => 0);
  // #1174: same retention window for sampled block-import timings.
  await pruneExecMetrics(q, deps.retentionDays ?? envNum(process.env, 'HOST_HEALTH_RETENTION_DAYS', 7)).catch(() => 0);
  return summary;
}
