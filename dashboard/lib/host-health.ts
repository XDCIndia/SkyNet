/**
 * lib/host-health.ts — host health block from the agents (#1170 #1179 #1180
 * #1181 #1182 #1184).
 *
 * Wire format: the `host_health` (Go agent) / `hostHealth` (skyone) heartbeat
 * object, snake_case inside. Contract: every field is optional and an
 * unmeasured signal is simply absent — old agents that send nothing keep
 * working, and one malformed field never rejects the heartbeat (each field
 * falls back to `undefined`). Values are clamped to sane physical ranges.
 */

import { z } from 'zod';

const MAX_STR = 200;

/** finite number clamped to [min, max]; anything else becomes undefined. */
const num = (min: number, max: number) =>
  z
    .number()
    .finite()
    .transform((v) => Math.min(max, Math.max(min, v)))
    .optional()
    .catch(undefined);
const pct = () => num(0, 100);
const count = (max = 1e15) => num(0, max);
const str = () => z.string().max(MAX_STR).optional().catch(undefined);
const bool = () => z.boolean().optional().catch(undefined);
const obj = <T extends z.ZodTypeAny>(s: T) => s.optional().catch(undefined);

const saturation = z.object({
  psi_cpu_some_pct: pct(),
  psi_io_some_pct: pct(),
  psi_memory_some_pct: pct(),
  load1: num(0, 1e5),
  load5: num(0, 1e5),
  swap_used_pct: pct(),
  oom_kills_delta: count(1e9),
  io_util_pct: pct(),
  io_await_ms: num(0, 1e7),
});

const filesystem = z.object({
  inodes_used_pct: pct(),
  inodes_free: count(),
  fs_readonly: bool(),
  fs_mountpoint: str(),
  fs_device: str(),
});

const network = z.object({
  net_rx_err_pct: pct(),
  net_tx_err_pct: pct(),
  net_drop_pct: pct(),
  tcp_retrans_pct: pct(),
  conntrack_used_pct: pct(),
  fd_used_pct: pct(),
});

const clientProcess = z.object({
  pid: count(2 ** 31),
  cpu_pct: num(0, 1e5), // per-core convention, may exceed 100
  rss_bytes: count(),
  open_fds: count(1e9),
  threads: count(1e9),
  start_time: count(),
  uptime_sec: count(),
  container: obj(
    z.object({
      cpu_pct: num(0, 1e5),
      mem_bytes: count(),
      restart_count: count(1e9),
    })
  ),
});

const clientUnit = z.object({
  manager: str(),
  unit: str(),
  container_id: str(),
  active_state: str(),
  sub_state: str(),
  n_restarts: count(1e9),
  result: str(),
  active_enter_ts: str(),
  oom_killed: bool(),
});

const hardware = z.object({
  nvme_percentage_used: pct(),
  nvme_critical_warning: count(255),
  temp_max_c: num(-50, 150),
  ecc_uncorrectable: count(),
  raid_degraded: count(1e6),
});

export const hostHealthSchema = z.object({
  boot_time: count(),
  uptime_sec: count(),
  planned_maintenance: bool(),
  saturation: obj(saturation),
  filesystem: obj(filesystem),
  network: obj(network),
  client_process: obj(clientProcess),
  client_unit: obj(clientUnit),
  hardware: obj(hardware),
});

export type HostHealth = z.infer<typeof hostHealthSchema>;

/** Drop undefined leaves and empty objects so the stored document stays small. */
function prune(v: unknown): unknown {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      const p = prune(val);
      if (p === undefined) continue;
      out[k] = p;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  return v;
}

/**
 * Validate + clamp a raw host_health value. Returns null when absent,
 * malformed, or empty — never throws.
 */
export function parseHostHealth(raw: unknown): HostHealth | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = hostHealthSchema.safeParse(raw);
  if (!parsed.success) return null;
  return (prune(parsed.data) as HostHealth | undefined) ?? null;
}
