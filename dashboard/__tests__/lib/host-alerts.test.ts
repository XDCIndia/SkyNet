import { describe, it, expect, vi } from 'vitest';
import {
  evaluateHostSamples,
  detectUnexpectedReboot,
  hostAlertThresholds,
  hostAlertFingerprint,
  runHostAlerts,
  type HostSample,
} from '@/lib/host-alerts';
import type { HostHealth } from '@/lib/host-health';

const T = hostAlertThresholds({} as NodeJS.ProcessEnv);
const NOW = Date.UTC(2026, 9, 20, 12, 0, 0);
const MIN = 60_000;

/** One sample per minute for `count` minutes ending at NOW. */
function series(count: number, f: (i: number) => HostHealth): HostSample[] {
  return Array.from({ length: count }, (_, i) => ({ at: NOW - (count - 1 - i) * MIN, data: f(i) }));
}
const types = (s: HostSample[], t = T) => evaluateHostSamples(s, t).map((x) => x.type);

describe('hostAlertThresholds', () => {
  it('has conservative defaults and honours env overrides', () => {
    expect(T).toMatchObject({ crashLoopRestarts: 3, inodePct: 90, psiMemoryPct: 40, ioUtilPct: 90, netErrPct: 1, conntrackPct: 80, diskWearPct: 80, tempC: 80, clientRssBytes: 0 });
    expect(hostAlertThresholds({ HOST_ALERT_INODE_PCT: '95', HOST_ALERT_CLIENT_RSS_GB: '8' } as any)).toMatchObject({ inodePct: 95, clientRssBytes: 8 * 1024 ** 3 });
    expect(hostAlertThresholds({ HOST_ALERT_INODE_PCT: 'abc' } as any).inodePct).toBe(90);
  });
});

describe('evaluateHostSamples', () => {
  it('fires nothing for empty input and for an old agent that reports nothing', () => {
    expect(types([])).toEqual([]);
    expect(types(series(10, () => ({})))).toEqual([]);
  });

  it('crash loop: restarts delta over the window, and counter reset', () => {
    expect(types(series(10, (i) => ({ client_unit: { n_restarts: 10 + Math.floor(i / 2) } })))).toContain('host_crash_loop'); // +4
    expect(types(series(10, (i) => ({ client_unit: { n_restarts: 10 + (i > 5 ? 1 : 0) } })))).not.toContain('host_crash_loop'); // +1
    // reset to 4 means 4 restarts since the reset
    expect(types(series(4, (i) => ({ client_unit: { n_restarts: i < 2 ? 100 : 4 } })))).toContain('host_crash_loop');
    // a single sample cannot prove a delta
    expect(types(series(1, () => ({ client_unit: { n_restarts: 99 } })))).not.toContain('host_crash_loop');
  });

  it('docker restart count feeds the crash-loop rule too', () => {
    const s = series(5, (i) => ({ client_process: { pid: 1, container: { restart_count: i * 2 } } }));
    expect(types(s)).toContain('host_crash_loop');
  });

  it('failed unit and read-only fs are immediate and critical', () => {
    const f = evaluateHostSamples(series(1, () => ({ client_unit: { active_state: 'failed', unit: 'xdc.service' }, filesystem: { fs_readonly: true } })), T);
    expect(f.map((x) => x.type).sort()).toEqual(['host_fs_readonly', 'host_unit_failed']);
    expect(f.every((x) => x.severity === 'critical')).toBe(true);
  });

  it('inode exhaustion respects the threshold', () => {
    expect(types(series(1, () => ({ filesystem: { inodes_used_pct: 91 } })))).toContain('host_inode_exhaustion');
    expect(types(series(1, () => ({ filesystem: { inodes_used_pct: 90 } })))).not.toContain('host_inode_exhaustion');
  });

  it('any OOM kill in the window fires; an old one does not', () => {
    expect(types(series(5, (i) => ({ saturation: { oom_kills_delta: i === 2 ? 1 : 0 } })))).toContain('host_oom_kill');
    expect(types(series(30, (i) => ({ saturation: { oom_kills_delta: i === 0 ? 1 : 0 } })))).not.toContain('host_oom_kill');
  });

  it('sustained rules need the whole window, not one spike', () => {
    const high = series(8, () => ({ saturation: { psi_memory_some_pct: 55, io_util_pct: 97 } }));
    expect(types(high)).toEqual(expect.arrayContaining(['host_memory_pressure', 'host_io_saturation']));
    const spike = series(8, (i) => ({ saturation: { psi_memory_some_pct: i === 7 ? 90 : 5 } }));
    expect(types(spike)).not.toContain('host_memory_pressure');
    // agent just started: two samples one minute apart cannot prove 5 minutes
    expect(types(series(2, () => ({ saturation: { psi_memory_some_pct: 90 } })))).not.toContain('host_memory_pressure');
  });

  it('network, conntrack, fd', () => {
    const s = series(12, () => ({ network: { net_rx_err_pct: 2, conntrack_used_pct: 85, fd_used_pct: 95 } }));
    expect(types(s)).toEqual(expect.arrayContaining(['host_net_errors', 'host_conntrack_high', 'host_fd_exhaustion']));
  });

  it('hardware: wear, critical warning, temperature, raid', () => {
    expect(types(series(1, () => ({ hardware: { nvme_percentage_used: 85 } })))).toContain('host_disk_wear');
    const crit = evaluateHostSamples(series(1, () => ({ hardware: { nvme_percentage_used: 10, nvme_critical_warning: 4 } })), T);
    expect(crit[0]).toMatchObject({ type: 'host_disk_wear', severity: 'critical' });
    expect(types(series(8, () => ({ hardware: { temp_max_c: 85 } })))).toContain('host_over_temperature');
    expect(types(series(1, () => ({ hardware: { raid_degraded: 1 } })))).toContain('host_raid_degraded');
    expect(types(series(1, () => ({ hardware: { raid_degraded: 0, temp_max_c: 40, nvme_percentage_used: 5 } })))).toEqual([]);
  });

  it('client RSS rule is off by default and fires when a limit is set', () => {
    const s = series(1, () => ({ client_process: { pid: 1, rss_bytes: 9 * 1024 ** 3 } }));
    expect(types(s)).not.toContain('host_client_memory');
    expect(types(s, hostAlertThresholds({ HOST_ALERT_CLIENT_RSS_GB: '8' } as any))).toContain('host_client_memory');
  });
});

describe('detectUnexpectedReboot', () => {
  const at = (minAgo: number) => new Date(NOW - minAgo * MIN);
  it('alerts when the boot time changes within the window and no maintenance marker', () => {
    const f = detectUnexpectedReboot([{ boot_time: at(600), planned: false }, { boot_time: at(30), planned: false }], NOW, 6);
    expect(f?.type).toBe('host_unexpected_reboot');
    expect(f?.key).toBeTruthy();
  });
  it('ignores btime jitter, a single boot, old reboots and planned maintenance', () => {
    expect(detectUnexpectedReboot([{ boot_time: at(600), planned: false }, { boot_time: new Date(at(600).getTime() + 2000), planned: false }], NOW, 6)).toBeNull();
    expect(detectUnexpectedReboot([{ boot_time: at(30), planned: false }], NOW, 6)).toBeNull();
    expect(detectUnexpectedReboot([{ boot_time: at(2000), planned: false }, { boot_time: at(1000), planned: false }], NOW, 6)).toBeNull();
    expect(detectUnexpectedReboot([{ boot_time: at(600), planned: true }, { boot_time: at(30), planned: false }], NOW, 6)).toBeNull();
    expect(detectUnexpectedReboot([{ boot_time: at(600), planned: false }, { boot_time: at(30), planned: true }], NOW, 6)).toBeNull();
  });
});

describe('runHostAlerts', () => {
  const NODE = '550e8400-e29b-41d4-a716-446655440000';
  function harness(opts: { samples: HostSample[]; boots?: any[]; active?: any[]; insertRows?: any[] }) {
    const calls: { sql: string; params: any[] }[] = [];
    const q = vi.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM skynet.node_host_health h')) {
        return { rows: opts.samples.map((s) => ({ node_id: NODE, node_name: 'n1', collected_at: new Date(s.at).toISOString(), data: s.data })) };
      }
      if (sql.includes('GROUP BY node_id, boot_time')) return { rows: opts.boots ?? [] };
      if (sql.includes('FROM skynet.alerts WHERE status')) return { rows: opts.active ?? [] };
      if (sql.includes('INSERT INTO skynet.alerts')) return { rows: opts.insertRows ?? [{ id: 7 }] };
      if (sql.includes('UPDATE skynet.alerts')) return { rows: [], rowCount: 1 };
      if (sql.includes('DELETE FROM skynet.node_host_health')) return { rows: [], rowCount: 3 };
      return { rows: [] };
    });
    return { q: q as any, calls };
  }

  it('fires a deduped alert, notifies, and prunes', async () => {
    const h = harness({ samples: series(3, () => ({ filesystem: { fs_readonly: true, fs_mountpoint: '/data' } })) });
    const notify = vi.fn().mockResolvedValue(undefined);
    const sum = await runHostAlerts({ q: h.q, now: () => NOW, notify });
    expect(sum).toMatchObject({ nodesEvaluated: 1, fired: 1, resolved: 0, pruned: 3 });
    const ins = h.calls.find((c) => c.sql.includes('INSERT INTO skynet.alerts'))!;
    expect(ins.params[2]).toBe('host_fs_readonly');
    expect(ins.params[6]).toBe(hostAlertFingerprint(NODE, { type: 'host_fs_readonly' }));
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not re-fire an alert that is already active', async () => {
    const fp = hostAlertFingerprint(NODE, { type: 'host_fs_readonly' });
    const h = harness({ samples: series(3, () => ({ filesystem: { fs_readonly: true } })), active: [{ id: 1, node_id: NODE, fingerprint: fp }] });
    const sum = await runHostAlerts({ q: h.q, now: () => NOW, notify: vi.fn() });
    expect(sum.fired).toBe(0);
    expect(h.calls.some((c) => c.sql.includes('INSERT INTO skynet.alerts'))).toBe(false);
  });

  it('resolves an active alert once the condition clears', async () => {
    const h = harness({
      samples: series(3, () => ({ filesystem: { fs_readonly: false } })),
      active: [{ id: 1, node_id: NODE, fingerprint: hostAlertFingerprint(NODE, { type: 'host_fs_readonly' }) }],
    });
    const sum = await runHostAlerts({ q: h.q, now: () => NOW, notify: vi.fn() });
    expect(sum.resolved).toBe(1);
  });

  it('stale samples neither fire nor resolve', async () => {
    const stale = series(3, () => ({ filesystem: { fs_readonly: true } })).map((s) => ({ ...s, at: s.at - 60 * MIN }));
    const h = harness({ samples: stale, active: [{ id: 1, node_id: NODE, fingerprint: 'host-alert:host_raid_degraded:' + NODE }] });
    const sum = await runHostAlerts({ q: h.q, now: () => NOW, notify: vi.fn() });
    expect(sum).toMatchObject({ nodesEvaluated: 0, fired: 0, resolved: 0 });
  });

  it('raises the reboot alert from boot history', async () => {
    const h = harness({
      samples: series(3, () => ({ boot_time: 1 })),
      boots: [{ node_id: NODE, boot_time: new Date(NOW - 600 * MIN), planned: false }, { node_id: NODE, boot_time: new Date(NOW - 20 * MIN), planned: false }],
    });
    await runHostAlerts({ q: h.q, now: () => NOW, notify: vi.fn() });
    const ins = h.calls.find((c) => c.sql.includes('INSERT INTO skynet.alerts'))!;
    expect(ins.params[2]).toBe('host_unexpected_reboot');
  });

  it('a notification failure does not lose the alert', async () => {
    const h = harness({ samples: series(3, () => ({ hardware: { raid_degraded: 1 } })) });
    const sum = await runHostAlerts({ q: h.q, now: () => NOW, notify: vi.fn().mockRejectedValue(new Error('smtp down')) });
    expect(sum.fired).toBe(1);
  });
});
