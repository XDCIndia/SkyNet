#!/usr/bin/env node
/**
 * `skynet` CLI (#1146): thin wrapper over SkyNetClient / existing /api/v1 routes.
 *
 *   skynet status | nodes | node <id> | alerts | masternode <addr> | epoch | block-time
 *   flags: --json  --url <base>  --api-key <key>  --help
 *   env:   SKYNET_API_URL, SKYNET_API_KEY
 *
 * Exit codes: 0 ok, 1 API error, 2 usage error. The API key is never printed.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SkyNetClient, SkyNetError } from './index.js';

export interface CliIo {
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  out: (s: string) => void;
  err: (s: string) => void;
}

const USAGE = `Usage: skynet <command> [options]

Commands:
  status             Fleet status
  nodes              List nodes
  node <id>          One node
  alerts             List alerts (requires an API key)
  masternode <addr>  One masternode
  epoch              Current epoch and progress
  block-time         Average block time (seconds)

Options:
  --json             Print JSON
  --url <base>       API base URL (env SKYNET_API_URL)
  --api-key <key>    API key (env SKYNET_API_KEY)
  -h, --help         Show this help
`;

class UsageError extends Error {}

type Row = Record<string, unknown>;

function cell(v: unknown): string {
  if (v === null || v === undefined) return '-';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** Plain-text table for an array of objects, key/value list for one object. */
export function formatTable(data: unknown): string {
  const rows = pickRows(data);
  if (rows) {
    if (rows.length === 0) return '(none)';
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))]
      .filter((c) => rows.some((r) => typeof r[c] !== 'object' || r[c] === null))
      .slice(0, 8);
    const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
    const line = (vals: string[]) => vals.map((v, i) => v.padEnd(w[i] ?? 0)).join('  ').trimEnd();
    return [line(cols), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join('\n');
  }
  if (data && typeof data === 'object') {
    const e = Object.entries(data as Row);
    const k = Math.max(0, ...e.map(([key]) => key.length));
    return e.map(([key, v]) => `${key.padEnd(k)}  ${cell(v)}`).join('\n');
  }
  return cell(data);
}

function pickRows(data: unknown): Row[] | null {
  if (Array.isArray(data)) return data as Row[];
  if (data && typeof data === 'object') {
    for (const v of Object.values(data as Row)) {
      if (Array.isArray(v) && v.every((x) => x && typeof x === 'object')) return v as Row[];
    }
  }
  return null;
}

export async function run(argv: string[], io: CliIo): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          json: { type: 'boolean' },
          url: { type: 'string' },
          'api-key': { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
      });
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
    const { values, positionals } = parsed;
    const [cmd, arg] = positionals;
    if (values.help || !cmd) {
      io.out(USAGE);
      return values.help ? 0 : 2;
    }

    const needsArg = cmd === 'node' || cmd === 'masternode';
    const known = ['status', 'nodes', 'node', 'alerts', 'masternode', 'epoch', 'block-time'];
    if (!known.includes(cmd)) throw new UsageError(`unknown command "${cmd}"`);
    if (needsArg && !arg) throw new UsageError(`"${cmd}" needs an argument`);
    if (positionals.length > (needsArg ? 2 : 1)) throw new UsageError('too many arguments');

    const baseUrl = values.url ?? io.env.SKYNET_API_URL;
    const apiKey = values['api-key'] ?? io.env.SKYNET_API_KEY;
    if (!baseUrl) throw new UsageError('API URL missing: set SKYNET_API_URL or pass --url');
    if (cmd === 'alerts' && !apiKey) {
      throw new UsageError('API key missing: set SKYNET_API_KEY or pass --api-key');
    }

    const client = new SkyNetClient({ baseUrl, apiKey, fetch: io.fetch });
    let data: unknown;
    switch (cmd) {
      case 'status': data = await client.getStatus(); break;
      case 'nodes': data = await client.getNodes(); break;
      case 'node': data = await client.getNode(arg!); break;
      case 'alerts': data = await client.getAlerts(); break;
      case 'masternode': data = await client.getMasternode(arg!); break;
      case 'epoch': data = await client.getEpochStatus(); break;
      default: {
        const s = await client.getEpochStatus<{ averageBlockTime?: number }>();
        data = { averageBlockTimeSeconds: s?.averageBlockTime ?? null };
      }
    }
    io.out(values.json ? JSON.stringify(data, null, 2) : formatTable(data));
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`skynet: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    const msg = e instanceof SkyNetError ? `${e.message} (HTTP ${e.status})` : (e as Error).message;
    io.err(`skynet: ${msg}`);
    return 1;
  }
}

// Run only as the entry point (bin symlinks are resolved).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2), {
    env: process.env,
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  }).then((code) => process.exit(code));
}
