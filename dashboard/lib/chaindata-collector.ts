/**
 * Chaindata (datadir) size collector.
 *
 * Ethstats carries no disk usage, so SkyNet measures it: for each recently
 * seen node on CHAINDATA_CHAIN_IDS (opt-in, default none) it finds the node's datadir
 * on its host over SSH and runs a niced `du -sb`, then stores bytes + time on
 * skynet.nodes (migration 300). Node -> datadir comes from the running process
 * (`--ethstats NAME:` == node name, `--datadir`), else config/chaindata-map.json.
 * Every failure (ssh down, slow du) is per-host/per-node and leaves the last
 * known value in place.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface NodeRef { id: string; name: string; ip: string }

const SAFE_DIR = /^\/[\w./@:+-]+$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Lines are "<cwd>\t<cmdline with spaces>"; returns ethstats-name -> absolute datadir. */
export function parseProcessList(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [cwd, cmd] = line.split('\t');
    if (!cmd) continue;
    const name = /--ethstats\s+([^:\s]+):/.exec(cmd)?.[1];
    const dd = /--datadir[=\s]+(\S+)/.exec(cmd)?.[1];
    if (!name || !dd) continue;
    m.set(name, dd.startsWith('/') ? dd : path.posix.join(cwd || '/', dd));
  }
  return m;
}

/** `du -sb` output ("<bytes>\t<path>") -> path -> bytes. */
export function parseDu(out: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const line of out.split('\n')) {
    const [b, p] = line.split('\t');
    if (p && b && /^\d+$/.test(b)) m.set(p, Number(b));
  }
  return m;
}

const DISCOVER =
  `for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' <$p/cmdline 2>/dev/null); ` +
  `case "$c" in *--datadir*) printf '%s\\t%s\\n' "$(readlink $p/cwd)" "$c";; esac; done`;

export type Runner = (host: string, cmd: string, timeoutMs: number) => Promise<string>;

export const sshRunner: Runner = (host, cmd, timeoutMs) =>
  new Promise((resolve, reject) => {
    const local = host === (process.env.CHAINDATA_LOCAL_IP || '95.217.56.168');
    const [bin, args] = local
      ? ['sh', ['-c', cmd]]
      : ['ssh', ['-p', process.env.CHAINDATA_SSH_PORT || '12141', '-i', process.env.CHAINDATA_SSH_KEY || `${process.env.HOME}/.ssh/id_ed25519`,
          '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', `root@${host}`, cmd]];
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 << 20 }, (e, stdout) => (e ? reject(e) : resolve(stdout)));
  });

export type Overrides = Record<string, { dir: string; host?: string }>;

/** Exact name wins, then a `prefix*` key; entries pinned to another host are ignored. */
export function overrideDir(o: Overrides, name: string, host: string): string | undefined {
  const e = o[name] ?? Object.entries(o).find(([k]) => k.endsWith('*') && name.startsWith(k.slice(0, -1)))?.[1];
  return e && (!e.host || e.host === host) ? e.dir : undefined;
}

export function loadOverrides(file = path.join(process.cwd(), 'config/chaindata-map.json')): Overrides {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

/** Returns node id -> bytes for every node that could be measured. */
export async function collectChaindata(
  nodes: NodeRef[],
  run: Runner = sshRunner,
  overrides: Overrides = loadOverrides(),
  log: (msg: string, ctx?: Record<string, unknown>) => void = () => {},
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const byHost = new Map<string, NodeRef[]>();
  for (const n of nodes) if (IPV4.test(n.ip)) byHost.set(n.ip, [...(byHost.get(n.ip) ?? []), n]);

  for (const [host, hostNodes] of byHost) {
    try {
      const found = parseProcessList(await run(host, DISCOVER, 20_000));
      const dirOf = new Map<string, NodeRef[]>();
      for (const n of hostNodes) {
        const dir = found.get(n.name) ?? overrideDir(overrides, n.name, host);
        if (dir && SAFE_DIR.test(dir)) dirOf.set(dir, [...(dirOf.get(dir) ?? []), n]);
      }
      if (!dirOf.size) continue;
      // ponytail: one du per host, sequential; 4 min cap. Raise cap / split per dir if a host holds many TB.
      const du = parseDu(await run(host, `nice -n19 ionice -c3 du -sb ${[...dirOf.keys()].map((d) => `'${d}'`).join(' ')} 2>/dev/null; true`, 240_000));
      for (const [dir, ns] of dirOf) { const b = du.get(dir); if (b !== undefined) for (const n of ns) result.set(n.id, b); }
    } catch (err) {
      log('chaindata host failed, keeping last-known', { host, err: String(err) });
    }
  }
  return result;
}
